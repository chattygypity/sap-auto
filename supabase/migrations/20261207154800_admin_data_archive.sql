alter table public.iw29_imports add column archived_at timestamptz;

create table public.admin_data_archives (
  id uuid primary key,
  source text not null,
  kind text not null check (kind in ('imports','trips')),
  target_id uuid not null,
  target jsonb not null,
  counts jsonb not null,
  payload jsonb,
  archived_at timestamptz not null default clock_timestamp(),
  archived_by uuid not null,
  archive_reason text not null check (length(trim(archive_reason)) between 1 and 250),
  restored_at timestamptz,
  restored_by uuid,
  restore_reason text check (length(trim(restore_reason)) between 1 and 250),
  check ((restored_at is null)=(payload is not null)),
  check ((restored_at is null)=(restored_by is null) and (restored_at is null)=(restore_reason is null))
);

create unique index admin_data_archive_active
  on public.admin_data_archives(source,kind,target_id) where restored_at is null;
create index admin_data_archive_history
  on public.admin_data_archives(source,kind,archived_at desc,id);
alter table public.admin_data_archives enable row level security;
revoke all on public.admin_data_archives from public,anon,authenticated,service_role;

create function public.admin_data_list(
  p_source text,p_actor uuid,p_kind text,p_from date,p_to date,p_offset integer,p_archive boolean
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan.';
  end if;
  if p_kind is null or p_kind not in ('imports','trips') or p_from>p_to
      or p_offset is null or p_offset<0 or p_archive is null then
    raise sqlstate 'PT400' using message='Filter inventaris tidak valid.';
  end if;
  return (
    with items as (
      select i.id,i.selected_on as day,i.imported_at as sort_at,
        jsonb_build_object('id',i.id,'label',i.file_name,'day',i.selected_on) as data
      from public.iw29_imports i
      where not p_archive and p_kind='imports' and i.source=p_source and i.archived_at is null
      union all
      select t.id,(coalesce(t.start_at,t.assigned_at) at time zone 'Asia/Makassar')::date,
        coalesce(t.start_at,t.assigned_at),
        jsonb_build_object('id',t.id,'label',t.driver_name,'day',
          (coalesce(t.start_at,t.assigned_at) at time zone 'Asia/Makassar')::date,
          'status',t.status,'plate',t.plate)
      from public.odo_trips t where not p_archive and p_kind='trips' and t.source=p_source
      union all
      select a.id,(a.target->>'day')::date,a.archived_at,
        a.target || jsonb_build_object('archiveId',a.id,'counts',a.counts,'archivedAt',a.archived_at,
          'archiveReason',a.archive_reason,'restoredAt',a.restored_at,'restoreReason',a.restore_reason)
      from public.admin_data_archives a where p_archive and a.kind=p_kind and a.source=p_source
    ), page as (
      select * from items where (p_from is null or day>=p_from) and (p_to is null or day<=p_to)
      order by case when not p_archive then day end desc nulls last,sort_at desc nulls last,id
      limit 26 offset p_offset
    )
    select jsonb_build_object(
      'rows',coalesce((select jsonb_agg(r.data order by case when not p_archive then r.day end desc nulls last,
         r.sort_at desc nulls last,r.id) from (
        select * from page order by case when not p_archive then day end desc nulls last,
          sort_at desc nulls last,id limit 25
      ) r),'[]'::jsonb),
      'more',(select count(*)>25 from page)
    )
  );
end;
$$;

-- A queued upload cannot reopen a trip that has moved to the archive.
create function public.odo_check_archived_trip()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists(select from public.admin_data_archives a where a.source=new.source and a.kind='trips'
    and a.target_id=new.id and a.restored_at is null) then
    raise sqlstate 'PT409' using message='Trip ini ada di arsip. Hubungi Admin Data untuk memulihkannya.';
  end if;
  return new;
end;
$$;

create trigger odo_check_archived_trip before insert on public.odo_trips
  for each row execute function public.odo_check_archived_trip();

create function public.admin_data_change(
  p_source text,p_actor uuid,p_action text,p_kind text,p_id uuid,p_request uuid,p_reason text,p_demo boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  entry public.admin_data_archives%rowtype;
  impact jsonb;
  affected jsonb;
  saved jsonb;
  reason text := trim(coalesce(p_reason,''));
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan.';
  end if;
  if p_action is null or p_action not in ('archive','restore') or p_id is null
      or length(reason) not between 1 and 250 then
    raise sqlstate 'PT400' using message='Pilih data dan isi alasan maksimal 250 karakter.';
  end if;
  if p_action='archive' and
      (p_kind is null or p_kind not in ('imports','trips') or p_demo is distinct from true or p_request is null) then
    raise sqlstate 'PT400' using message='Konfirmasikan bahwa data yang dipilih berasal dari demo.';
  end if;

  -- Use the same lock order as BBM processing and Odometer-linked posting.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:'||p_source,0));

  if p_action='restore' then
    select * into entry from public.admin_data_archives where source=p_source and id=p_id;
    if not found then raise sqlstate 'PT404' using message='Arsip tidak ditemukan pada dataset ini.'; end if;
    if entry.restored_at is not null then
      return jsonb_build_object('archiveId',entry.id,'restored',true,'already',true);
    end if;

    update public.admin_data_archives set restored_at=clock_timestamp(),restored_by=p_actor,
      restore_reason=reason,payload=null where source=p_source and id=p_id;
    if entry.kind='imports' then
      insert into public.iw29_snapshots
      select * from jsonb_populate_recordset(null::public.iw29_snapshots,entry.payload->'snapshots');
      update public.iw29_imports set archived_at=null where source=p_source and id=entry.target_id;
      if not found then raise sqlstate 'PT409' using message='Tanda terima impor tidak tersedia.'; end if;
    else
      insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at,end_at,
        status,final_start,final_end,revision,bbm_notif,assignment_id,assigned_at)
      select t.source,t.id,t.driver_id,t.driver_name,t.vehicle_id,t.plate,t.destination,t.start_at,t.end_at,
        t.status,t.final_start,t.final_end,t.revision,t.bbm_notif,t.assignment_id,t.assigned_at
      from jsonb_populate_record(null::public.odo_trips,entry.payload->'trip') t;
      insert into public.odo_photos
      select * from jsonb_populate_recordset(null::public.odo_photos,entry.payload->'photos');
      insert into public.odo_trip_events
      select * from jsonb_populate_recordset(null::public.odo_trip_events,entry.payload->'events');
      insert into public.odo_ai_reads
      select * from jsonb_populate_recordset(null::public.odo_ai_reads,entry.payload->'aiReads');
    end if;
    return jsonb_build_object('archiveId',entry.id,'restored',true);
  end if;

  select * into entry from public.admin_data_archives where id=p_request and source=p_source;
  if found then
    if entry.kind<>p_kind or entry.target_id<>p_id or entry.archived_by<>p_actor then
      raise sqlstate 'PT409' using message='ID permintaan sudah digunakan.';
    end if;
    return jsonb_build_object('archiveId',entry.id,'restored',entry.restored_at is not null,'already',true);
  end if;
  if exists(select from public.admin_data_archives a where a.source=p_source and a.kind=p_kind
    and a.target_id=p_id and a.restored_at is null) then
    raise sqlstate 'PT409' using message='Data sudah ada di tab Arsip.';
  end if;

  impact := public.admin_data_preview(p_source,p_actor,p_kind,null,null,0,p_id);
  affected := impact->'counts';
  if (affected->>'requests')::bigint>0 or (affected->>'realizations')::bigint>0
      or (affected->>'sheetRows')::bigint>0 then
    raise sqlstate 'PT409' using message='Data terkait permintaan atau transaksi BBM. Arsip diblokir.';
  end if;

  if p_kind='imports' then
    if exists(select from public.iw29_snapshots s join public.bbm_realizations r
      on r.source=s.source and r.sap_order=nullif(s.data->>'order','')
      where s.source=p_source and s.import_id=p_id) then
      raise sqlstate 'PT409' using message='Nomor order sudah digunakan pada realisasi BBM.';
    end if;
    if exists(select from public.iw29_export_jobs j
      left join public.iw29_uploads u on u.source=j.source and u.id=j.upload_id
      where j.source=p_source and (j.receipt_id=p_id or u.import_id=p_id)
        and j.status in ('WAITING','RUNNING','AWAITING_SAP_DECISION','XLSX_READY','CHECK_REQUIRED')) then
      raise sqlstate 'PT409' using message='Job ekspor untuk batch ini belum selesai.';
    end if;
    with moved as (delete from public.iw29_snapshots where source=p_source and import_id=p_id returning *)
    select jsonb_build_object('snapshots',coalesce(jsonb_agg(to_jsonb(moved)),'[]'::jsonb))
      into saved from moved;
    update public.iw29_imports set archived_at=clock_timestamp() where source=p_source and id=p_id;
  else
    if impact->'target'->>'status' in ('WAITING','ACTIVE') or (affected->>'pendingPhotos')::bigint>0 then
      raise sqlstate 'PT409' using message='Tuntaskan trip dan unggahan foto sebelum mengarsipkan.';
    end if;
    perform 1 from public.odo_photos where source=p_source and trip_id=p_id for update;
    perform 1 from public.odo_ai_reads where source=p_source and trip_id=p_id for update;
    if exists(select from public.odo_ai_reads where source=p_source and trip_id=p_id
      and status='RUNNING' and lease_until>clock_timestamp()) then
      raise sqlstate 'PT409' using message='Pembacaan foto masih berlangsung. Coba lagi setelah selesai.';
    end if;

    with moved as (delete from public.odo_ai_reads where source=p_source and trip_id=p_id returning *)
    select jsonb_build_object('aiReads',coalesce(jsonb_agg(to_jsonb(moved)),'[]'::jsonb))
      into saved from moved;
    with moved as (delete from public.odo_photos where source=p_source and trip_id=p_id returning *)
    select saved || jsonb_build_object('photos',coalesce(jsonb_agg(to_jsonb(moved)),'[]'::jsonb))
      into saved from moved;
    with moved as (delete from public.odo_trip_events where source=p_source and trip_id=p_id returning *)
    select saved || jsonb_build_object('events',coalesce(jsonb_agg(to_jsonb(moved)),'[]'::jsonb))
      into saved from moved;
    with moved as (delete from public.odo_trips where source=p_source and id=p_id returning *)
    select saved || jsonb_build_object('trip',to_jsonb(moved)) into strict saved from moved;
  end if;
  insert into public.admin_data_archives(id,source,kind,target_id,target,counts,payload,archived_by,archive_reason)
    values(p_request,p_source,p_kind,p_id,impact->'target',affected,saved,p_actor,reason);
  return jsonb_build_object('archiveId',p_request,'restored',false);
exception when unique_violation or foreign_key_violation or check_violation then
  raise sqlstate 'PT409' using message='Data berbenturan dengan data aktif atau rujukan terkait. Perubahan dibatalkan.';
end;
$$;

revoke all on function public.odo_check_archived_trip() from public,anon,authenticated,service_role;
revoke all on function public.admin_data_list(text,uuid,text,date,date,integer,boolean) from public,anon,authenticated;
revoke all on function public.admin_data_change(text,uuid,text,text,uuid,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.admin_data_list(text,uuid,text,date,date,integer,boolean) to service_role;
grant execute on function public.admin_data_change(text,uuid,text,text,uuid,uuid,text,boolean) to service_role;

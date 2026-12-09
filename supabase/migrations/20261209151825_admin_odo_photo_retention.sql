-- Inventaris dan simulasi retensi. Metadata storage.objects hanya dibaca.
create table public.odo_retention_protected_uploads (
  source text not null,
  upload_id uuid not null,
  reason text not null check (length(reason) between 1 and 250),
  added_at timestamptz not null default now(),
  primary key (source,upload_id)
);
create index odo_retention_protected_upload_lookup on public.odo_retention_protected_uploads (upload_id);

create table public.odo_retention_holds (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  trip_id uuid not null,
  active boolean not null,
  reason text not null check (length(btrim(reason)) between 1 and 250),
  actor_id uuid not null references auth.users(id),
  changed_at timestamptz not null default clock_timestamp()
);
create index odo_retention_holds_trip on public.odo_retention_holds (source,trip_id,changed_at desc);

alter table public.odo_retention_protected_uploads enable row level security;
alter table public.odo_retention_holds enable row level security;
revoke all on public.odo_retention_protected_uploads,public.odo_retention_holds from public,anon,authenticated,service_role;
grant select on public.odo_retention_protected_uploads to service_role;
grant select,insert on public.odo_retention_holds to service_role;

-- Simpan ID unggahan yang masih dirujuk oleh cadangan reset pilot.
do $$
begin
  if to_regclass('sap_pilot_reset_backup.reset_20261209_iw29') is not null then
    insert into public.odo_retention_protected_uploads(source,upload_id,reason)
      select distinct 'iw29',(photo->>'upload_id')::uuid,'Cadangan reset pilot 9 Desember 2026'
      from sap_pilot_reset_backup.reset_20261209_iw29 b
      cross join lateral jsonb_array_elements(b.rows) as photo
      where b.table_name='odo_photos' and photo->>'source'='iw29'
        and photo->>'upload_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      on conflict do nothing;
  end if;
end
$$;

create function public.admin_odo_retention_hold(
  p_source text,p_actor uuid,p_trip uuid,p_active boolean,p_reason text
) returns void language plpgsql security invoker set search_path='' as $$
declare
  current_hold boolean;
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Administrasi diperlukan.';
  end if;
  if p_active is null or p_reason is null or length(btrim(p_reason)) not between 1 and 250 then
    raise sqlstate 'PT400' using message='Isi alasan penahanan atau pelepasan, maksimal 250 karakter.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo-retention:'||p_source,0));
  if not exists(select from public.odo_trips where source=p_source and id=p_trip) then
    raise sqlstate 'PT404' using message='Trip odometer tidak ditemukan.';
  end if;
  select active into current_hold from public.odo_retention_holds
    where source=p_source and trip_id=p_trip order by changed_at desc,id desc limit 1;
  if coalesce(current_hold,false)=p_active then return; end if;
  insert into public.odo_retention_holds(source,trip_id,active,reason,actor_id)
    values(p_source,p_trip,p_active,btrim(p_reason),p_actor);
end
$$;

create function public.admin_odo_retention_preview(
  p_source text,p_actor uuid,p_days integer,p_filter text,p_offset integer
) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare
  payload jsonb;
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Administrasi diperlukan.';
  end if;
  if p_days is null or p_days not between 7 and 3650
    or p_filter is null or p_filter not in ('all','eligible','protected','unlinked','missing')
    or p_offset is null or p_offset not between 0 and 1000000 then
    raise sqlstate 'PT400' using message='Periode atau filter retensi tidak valid.';
  end if;

  with objects as materialized (
    select o.name,o.created_at,o.updated_at,
      substring(o.name from '^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:-panel)?\.png$')::uuid as upload_id,
      o.name like '%-panel.png' as panel,
      case when o.metadata->>'size' ~ '^[0-9]{1,14}$' then (o.metadata->>'size')::bigint end as bytes,
      coalesce(o.is_versioned,false) as versioned
    from storage.objects o
    where o.bucket_id='odo-private' and o.archived_at is null and not coalesce(o.is_delete_marker,false)
  ), expected as (
    select p.source,p.trip_id,p.stage,p.upload_id,
      p.upload_id::text||case when v.panel then '-panel.png' else '.png' end as name
    from public.odo_photos p cross join lateral (values(false),(true)) v(panel)
    where p.source=p_source and p.stored_at is not null and (not v.panel or p.context_digest is not null)
  ), evidence as (
    select o.name,o.created_at,o.updated_at,o.bytes,o.versioned,o.upload_id,o.panel,
      p.source,p.trip_id,p.stage,p.stored_at,p.context_digest,p.captured_at
    from objects o left join public.odo_photos p on p.upload_id=o.upload_id
    union all
    select e.name,null,null,null,false,e.upload_id,e.name like '%-panel.png',
      p.source,p.trip_id,p.stage,p.stored_at,p.context_digest,p.captured_at
    from expected e join public.odo_photos p on p.upload_id=e.upload_id
    where not exists(select from objects o where o.name=e.name)
  ), classified as (
    select e.name,e.bytes,e.created_at,
      case when e.source=p_source then e.source end as source,
      case when e.source=p_source then e.trip_id end as trip_id,
      case when e.source=p_source then e.stage end as stage,
      case when e.source=p_source then t.status end as trip_status,
      case when e.source=p_source then h.active else false end as manual_hold,
      case when e.source=p_source and h.active then h.reason end as hold_reason,
      v.verified_at,
      case
        when e.created_at is null then 'missing'
        when e.versioned then 'versioned'
        when exists(select from public.odo_retention_protected_uploads b where b.upload_id=e.upload_id) then 'backup'
        when e.source is null or (e.panel and e.context_digest is null) then 'unlinked'
        when e.source<>p_source then 'other_source'
        when coalesce(h.active,false) then 'hold'
        when t.bbm_notif is not null or exists(select from public.bbm_realizations b where b.source=t.source and b.odo_trip_id=t.id) then 'bbm'
        when e.stored_at is null then 'upload'
        when t.status in ('WAITING','ACTIVE','REVIEW') then 'in_use'
        when t.status is distinct from 'VERIFIED' then 'other_status'
        when exists(select from public.odo_ai_reads a where a.source=t.source and a.trip_id=t.id and a.status='RUNNING'
          and a.lease_until>now()) then 'ai'
        when v.verified_at is null then 'no_verification'
        when e.bytes is null then 'no_size'
        when greatest(v.verified_at,e.updated_at,e.created_at,e.stored_at)> now()-make_interval(days=>p_days) then 'recent'
        else 'eligible'
      end as state
    from evidence e
    left join public.odo_trips t on t.source=e.source and t.id=e.trip_id
    left join lateral (select active,reason from public.odo_retention_holds
      where source=e.source and trip_id=e.trip_id order by changed_at desc,id desc limit 1) h on true
    left join lateral (select max(created_at) as verified_at from public.odo_trip_events
      where source=e.source and trip_id=e.trip_id and action='review') v on true
  ), filtered as (
    select * from classified where p_filter='all' or p_filter=state
      or (p_filter='protected' and state not in ('eligible','unlinked','missing'))
  )
  select jsonb_build_object('bucket','odo-private','verifiedDays',p_days,'checkedAt',now(),
    'objects',(select count(*) from objects),
    'bytes',(select coalesce(sum(bytes),0) from objects),
    'recentBytes',(select coalesce(sum(bytes),0) from objects where created_at>=now()-interval '7 days'),
    'candidates',(select count(*) from classified where state='eligible'),
    'candidateBytes',(select coalesce(sum(bytes),0) from classified where state='eligible'),
    'counts',coalesce((select jsonb_object_agg(state,amount) from (select state,count(*) amount from classified group by state) s),'{}'::jsonb),
    'total',(select count(*) from filtered),
    'rows',coalesce((select jsonb_agg(to_jsonb(r) order by (r.state='eligible') desc,r.created_at desc nulls last,r.name)
      from (select * from filtered order by (state='eligible') desc,created_at desc nulls last,name limit 25 offset p_offset) r),'[]'::jsonb))
  into payload;
  return payload;
end
$$;

revoke all on function public.admin_odo_retention_hold(text,uuid,uuid,boolean,text),
  public.admin_odo_retention_preview(text,uuid,integer,text,integer) from public,anon,authenticated;
grant execute on function public.admin_odo_retention_hold(text,uuid,uuid,boolean,text),
  public.admin_odo_retention_preview(text,uuid,integer,text,integer) to service_role;

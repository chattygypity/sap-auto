alter table public.bbm_realizations add column sap_automatic boolean not null default false;

create table public.iw29_bbm_review (
  source text not null,
  snapshot_key text not null,
  reason text not null,
  primary key (source,snapshot_key),
  foreign key (source,snapshot_key) references public.iw29_snapshots(source,snapshot_key) on delete cascade
);
alter table public.iw29_bbm_review enable row level security;
revoke all on public.iw29_bbm_review from public,anon,authenticated;
grant select,insert,update,delete on public.iw29_bbm_review to service_role;

create function public.iw29_has_completed_bbm(p_data jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select public.iw29_is_actionable(p_data->>'systemStatus') and coalesce(p_data->>'order' ~ '^[0-9]{5,20}$',false)
$$;
revoke all on function public.iw29_has_completed_bbm(jsonb) from public,anon,authenticated;
grant execute on function public.iw29_has_completed_bbm(jsonb) to service_role;

-- Accounting writes run under the same per-source locks as manual BBM posting.
create function public.bbm_record_iw29(p_source text,p_actor uuid,p_import uuid,p_rows jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  c public.iw29_snapshots%rowtype;
  n public.bbm_realizations%rowtype;
  catalog public.bbm_sheet_sync%rowtype;
  mapped public.iw29_cost_centers%rowtype;
  report_unit jsonb;
  day_at date;
  order_no text;
  requester_name text;
  qty numeric;
  fuel_key text;
  active_rate numeric;
  high_rate numeric;
  effective date;
  issue text;
  recorded_count integer := 0;
  review_count integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:' || p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:' || p_source,0));
  select s.* into catalog from public.bbm_sheet_current d
    join public.bbm_sheet_sync s on s.id=d.sync_id where d.source=p_source;

  for c in
    with submitted as (
      select notif from public.iw29_snapshots where source=p_source and import_id=p_import and valid_notif
      union
      select row_data->>'notif' from jsonb_array_elements(p_rows) row_data
    )
    select w.* from public.iw29_candidates w join submitted u on u.notif=w.notif
    where w.source=p_source and w.valid_notif and public.iw29_is_actionable(w.data->>'systemStatus')
    order by w.exported_at desc,w.row_number,w.snapshot_key
  loop
    order_no:=c.data->>'order';
    select * into n from public.bbm_realizations where source=p_source and notif=c.notif;
    if (n.id is not null and (not n.sap_automatic or n.version_snapshot=c.snapshot_key))
      or exists(select from public.bbm_sheet_rows h where h.sync_id=catalog.id
        and (h.notif=c.notif or (h.sap_order<>'' and h.sap_order=order_no))) then
      delete from public.iw29_bbm_review where source=p_source and snapshot_key=c.snapshot_key;
      if public.iw29_has_completed_bbm(c.data) then recorded_count:=recorded_count+1; end if;
      continue;
    end if;

    day_at:=case when pg_input_is_valid(c.data->>'day','date') then (c.data->>'day')::date end;
    qty:=case when c.data->>'liters' ~ '^[0-9]+([.][0-9]+)?$' then (c.data->>'liters')::numeric end;
    requester_name:=nullif(btrim(c.data->>'reportedBy'),'');
    fuel_key:=nullif(btrim(c.data->>'fuel'),'');
    select * into mapped from public.iw29_cost_centers
      where cost_center=public.iw29_cost_center_code(c.data->>'costCenter');
    select u.item into report_unit from jsonb_array_elements(catalog.catalog->'units') u(item)
      where lower(u.item->>'unit')=lower(mapped.unit)
      order by u.item->>'unit' limit 1;
    if report_unit is null and mapped.dept is not null then
      report_unit:=jsonb_build_object('unit',mapped.unit,'dept',mapped.dept);
    end if;
    select (v.item->>'day')::date,min((v.item->>'rate')::numeric),max((v.item->>'rate')::numeric),min(v.item->>'fuel')
      into effective,active_rate,high_rate,fuel_key
    from jsonb_array_elements(catalog.catalog->'rates') v(item)
    where lower(v.item->>'fuel')=lower(fuel_key) and (v.item->>'day')::date<=day_at
    group by (v.item->>'day')::date order by 1 desc limit 1;

    issue:=case
      when not public.iw29_has_completed_bbm(c.data) then 'Nomor order SAP belum tersedia atau belum valid.'
      when exists(select from public.bbm_realizations r where r.source=p_source and r.sap_order=order_no and r.notif<>c.notif)
        or exists(select from public.iw29_candidates w where w.source=p_source and w.notif<>c.notif
          and w.valid_notif and w.data->>'order'=order_no and public.iw29_has_completed_bbm(w.data))
        then 'Nomor order sudah digunakan oleh notifikasi lain.'
      when day_at is null or day_at not between date '2000-01-01' and (clock_timestamp() at time zone 'Asia/Makassar')::date
        then 'Periksa tanggal notifikasi SAP.'
      when requester_name is null or length(requester_name)>160 then 'Periksa Reported by pada data SAP.'
      when nullif(btrim(c.data->>'fuel'),'') is null or qty is null or qty not between 0.000001 and 1000000
        then 'Periksa jenis BBM dan liter pada Sort field.'
      when report_unit is null then 'Cost Center belum terpetakan ke unit dan departemen.'
      when active_rate is null or active_rate<>high_rate or active_rate not between 0.000001 and 1000000000
        then 'Tarif BBM belum tersedia atau bertentangan pada tanggal notifikasi.'
    end;
    if issue is not null then
      insert into public.iw29_bbm_review(source,snapshot_key,reason) values(p_source,c.snapshot_key,issue)
        on conflict(source,snapshot_key) do update set reason=excluded.reason;
      review_count:=review_count+1;
      continue;
    end if;

    if n.id is null then
      insert into public.bbm_realizations(source,request_id,actor_id,updated_by,version_snapshot,origin,status,day,sap_day,
        notif,sap_order,sap_status,sap_user_status,requester,unit,dept,category,fuel,liters,rate,rate_since,note,sap_automatic)
      values(p_source,gen_random_uuid(),p_actor,p_actor,c.snapshot_key,'SAP','TERCATAT',day_at,day_at,
        c.notif,order_no,c.data->>'systemStatus',c.data->>'userStatus',requester_name,report_unit->>'unit',report_unit->>'dept',
        'Dinas',fuel_key,qty,active_rate,effective,'',true);
    else
      update public.bbm_realizations set version_snapshot=c.snapshot_key,updated_by=p_actor,updated_at=clock_timestamp(),
        revision=revision+1,day=day_at,sap_day=day_at,sap_order=order_no,sap_status=c.data->>'systemStatus',
        sap_user_status=c.data->>'userStatus',requester=requester_name,unit=report_unit->>'unit',dept=report_unit->>'dept',
        fuel=fuel_key,liters=qty,rate=active_rate,rate_since=effective
      where id=n.id and sap_automatic;
    end if;
    delete from public.iw29_bbm_review where source=p_source and snapshot_key=c.snapshot_key;
    recorded_count:=recorded_count+1;
  end loop;
  return jsonb_build_object('autoRecorded',recorded_count,'autoReview',review_count);
end;
$$;
revoke all on function public.bbm_record_iw29(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.bbm_record_iw29(text,uuid,uuid,jsonb) to service_role;

create or replace function public.iw29_commit_import(
  p_upload uuid, p_user uuid, p_sha256 text, p_selected date,
  p_exported timestamptz, p_rows jsonb, p_read integer default null
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  upload_row public.iw29_uploads%rowtype;
  receipt public.iw29_imports%rowtype;
  result_counts jsonb;
  totals jsonb;
  eligible integer;
  from_filtered_parser boolean := p_read is not null;
begin
  select * into strict upload_row from public.iw29_uploads
    where id = p_upload and user_id = p_user for update;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:' || upload_row.source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:' || upload_row.source, 0));

  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise sqlstate 'PT400' using message='Data impor IW29 tidak valid.';
  end if;
  -- Accept the previous web build during rollout, which sends the full sheet.
  if not from_filtered_parser then
    p_read := jsonb_array_length(p_rows);
    select coalesce(jsonb_agg(row_data),'[]'::jsonb) into p_rows
    from jsonb_array_elements(p_rows) row_data
    where public.iw29_is_actionable(row_data->'data'->>'systemStatus');
  end if;
  eligible := jsonb_array_length(p_rows);
  if p_read not between eligible and 15000 or exists(
    select from jsonb_array_elements(p_rows) row_data
    where not public.iw29_is_actionable(row_data->'data'->>'systemStatus')
  ) then
    raise sqlstate 'PT400' using message='Impor IW29 hanya menerima baris NOPR ORAS.';
  end if;
  totals:=jsonb_build_object('read',p_read,'eligible',eligible,'skipped',p_read-eligible);

  select * into receipt from public.iw29_imports
    where source = upload_row.source and sha256 = p_sha256;
  if found then
    if upload_row.import_id is not null and upload_row.import_id <> receipt.id then
      raise exception 'Sesi unggah sudah terhubung ke file lain';
    end if;
    if from_filtered_parser and not (receipt.counts ? 'read') then
      update public.iw29_imports set counts = receipt.counts || totals
        where id=receipt.id returning * into receipt;
    end if;
    if receipt.archived_at is null and (not (receipt.counts ? 'autoRecorded') or (receipt.counts->>'autoReview')::integer>0) then
      result_counts:=public.bbm_record_iw29(upload_row.source,p_user,receipt.id,p_rows);
      update public.iw29_imports set counts = receipt.counts || result_counts where id=receipt.id returning * into receipt;
    end if;
    update public.iw29_uploads set import_id = receipt.id where id = p_upload;
    return to_jsonb(receipt) || jsonb_build_object('already', true);
  end if;

  if upload_row.import_id is not null then
    raise exception 'Impor atau jumlah baris tidak valid';
  end if;

  insert into public.iw29_imports (source, sha256, file_name, object_path, selected_on, exported_at)
    values (upload_row.source, p_sha256, upload_row.file_name, upload_row.id::text || '.xlsx',
      p_selected, p_exported)
    returning * into receipt;

  with incoming as (
    select distinct on (r.snapshot_key) r.*
    from jsonb_to_recordset(p_rows) as r(snapshot_key text, row_number integer, notif text,
      valid_notif boolean, status text, indication boolean, reason text, data jsonb)
    order by r.snapshot_key, r.row_number
  ), fresh as (
    select i.*, i.valid_notif and (
      row_number() over (partition by i.notif order by i.row_number, i.snapshot_key) > 1
      or exists (
        select from public.iw29_snapshots s
        where s.source = upload_row.source and s.valid_notif and s.notif = i.notif
      )
    ) as revision
    from incoming i
    where not exists (
      select from public.iw29_snapshots s
      where s.source = upload_row.source and s.snapshot_key = i.snapshot_key
    )
  ), saved as (
    insert into public.iw29_snapshots (source, snapshot_key, import_id, exported_at, row_number,
      notif, valid_notif, status, indication, reason, data)
    select upload_row.source, snapshot_key, receipt.id, p_exported, row_number,
      notif, valid_notif, status, indication, reason, data from fresh
    returning snapshot_key
  )
  select jsonb_build_object(
    'ready', count(*) filter (where not f.revision and f.status = 'SIAP'),
    'review', count(*) filter (where not f.revision and f.status = 'TINJAU' and f.indication),
    'other', count(*) filter (where not f.revision and not f.indication),
    'revisions', count(*) filter (where f.revision),
    'duplicates', jsonb_array_length(p_rows) - count(*)
  ) into result_counts from fresh f join saved s using (snapshot_key);

  update public.iw29_imports set counts = totals || result_counts
    || public.bbm_record_iw29(upload_row.source,p_user,receipt.id,p_rows) where id = receipt.id returning * into receipt;
  update public.iw29_uploads set import_id = receipt.id where id = p_upload;
  return to_jsonb(receipt) || jsonb_build_object('already', false);
end;
$$;

create view public.iw29_work_items with (security_invoker=true) as
select c.*, coalesce(q.request_type,public.iw29_request_kind(c.data->>'description')) as request_type,
  public.iw29_has_completed_bbm(c.data) as sap_completed,
  case when public.iw29_is_actionable(c.data->>'systemStatus') then
    coalesce(i.reason,case
      when not public.iw29_has_completed_bbm(c.data) then 'Nomor order SAP belum tersedia atau belum valid.'
      when r.id is null and sheet.notif is null then 'Realisasi belum masuk laporan. Impor ulang data SAP.'
    end)
  end as sap_review,
  r.status as realization_status, sheet.notif is not null as sheets_recorded
from public.iw29_candidates c
left join public.bbm_requests q on q.source=c.source and q.notif=c.notif
left join public.iw29_bbm_review i on i.source=c.source and i.snapshot_key=c.snapshot_key
left join public.bbm_realizations r on r.source=c.source and r.notif=c.notif
left join public.bbm_sheet_current s on s.source=c.source
left join lateral (
  select h.notif from public.bbm_sheet_rows h
  where h.sync_id=s.sync_id and (h.notif=c.notif or (h.sap_order<>'' and h.sap_order=c.data->>'order'))
  order by h.sheet_row limit 1
) sheet on true;
revoke all on public.iw29_work_items from public,anon,authenticated;
grant select on public.iw29_work_items to service_role;

create or replace function public.bbm_process_request(p_source text,p_actor uuid,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  snap public.iw29_snapshots%rowtype;
  t public.odo_trips%rowtype;
  kind text := p_args->>'requestType';
  driver uuid := (p_args->>'driverId')::uuid;
  vehicle text := p_args->>'vehicleId';
  dest text := nullif(trim(p_args->>'destination'),'');
  driver_label text;
  plate_no text;
  assignment uuid;
  stamp timestamptz := clock_timestamp();
begin
  if not public.bbm_workflow_admin(p_source,p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
  end if;
  if kind is null or kind not in ('POOL','BBM_ONLY') then
    raise sqlstate 'PT400' using message='Pilih jenis permintaan SAP.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:'||p_source,0));
  select * into snap from public.iw29_candidates where source=p_source and valid_notif
    and snapshot_key=p_args->>'snapshot';
  if not found then raise sqlstate 'PT409' using message='Kandidat SAP sudah berubah. Buka ulang notifikasi.'; end if;
  select * into t from public.odo_trips where source=p_source and bbm_notif=snap.notif and status<>'CANCELLED';
  if p_args->>'operation'='cancel' then
    if t.status is distinct from 'WAITING' or t.revision is distinct from (p_args->>'revision')::integer
      or (not public.iw29_has_completed_bbm(snap.data)
        and exists(select from public.bbm_realizations where source=p_source and notif=snap.notif)) then
      raise sqlstate 'PT409' using message='Penugasan telah berubah atau sudah digunakan.';
    end if;
    update public.odo_trips set status='CANCELLED',revision=revision+1 where source=p_source and id=t.id;
    update public.odo_assignments set status='CANCELLED',cancelled_at=stamp,cancelled_by=p_actor,
      cancel_reason='Penugasan dibatalkan sebelum berangkat.' where source=p_source and id=t.assignment_id;
    insert into public.odo_trip_events(source,trip_id,revision,actor_id,action,reason)
    values(p_source,t.id,t.revision+1,p_actor,'cancel','Penugasan dibatalkan sebelum berangkat.');
    return public.bbm_request_state(p_source,p_actor,snap.notif);
  end if;
  if t.id is not null then
    if kind='POOL' and t.driver_id=driver and t.vehicle_id=vehicle and t.destination is not distinct from dest then
      return public.bbm_request_state(p_source,p_actor,snap.notif);
    end if;
    raise sqlstate 'PT409' using message='Notifikasi sudah memiliki penugasan.';
  end if;
  if not public.iw29_is_actionable(snap.data->>'systemStatus') then
    raise sqlstate 'PT409' using message='Penugasan baru memerlukan status NOPR ORAS.';
  end if;
  if not (kind='POOL' and public.iw29_has_completed_bbm(snap.data)) and (
    exists(select from public.bbm_realizations where source=p_source and notif=snap.notif)
    or exists(select from public.bbm_sheet_current c join public.bbm_sheet_rows r on r.sync_id=c.sync_id
      where c.source=p_source and r.notif=snap.notif)) then
    raise sqlstate 'PT409' using message='Notifikasi sudah memiliki catatan penyaluran.';
  end if;
  insert into public.bbm_requests(source,notif,request_type,snapshot_key,processed_by,processed_at)
    values(p_source,snap.notif,kind,snap.snapshot_key,p_actor,stamp)
    on conflict (source,notif) do update set request_type=excluded.request_type,snapshot_key=excluded.snapshot_key,
      processed_by=excluded.processed_by,processed_at=excluded.processed_at;
  if kind='POOL' then
    select driver_name into driver_label from public.odo_members
      where source=p_source and user_id=driver and active;
    select v.plate into plate_no from public.odo_vehicles(p_source) v where v.id=vehicle;
    if driver_label is null or plate_no is null or length(dest)>120 then
      raise sqlstate 'PT400' using message='Pilih driver dan kendaraan aktif. Tujuan maksimal 120 karakter.';
    end if;
    insert into public.odo_assignments(source,id,driver_id,vehicle_id,plate,status,created_at,approved_at,decided_by)
      values(p_source,gen_random_uuid(),driver,vehicle,plate_no,'APPROVED',stamp,stamp,p_actor) returning id into assignment;
    insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,status,bbm_notif,assignment_id,assigned_at)
      values(p_source,gen_random_uuid(),driver,driver_label,vehicle,plate_no,dest,'WAITING',snap.notif,assignment,stamp);
  end if;
  return public.bbm_request_state(p_source,p_actor,snap.notif);
exception when unique_violation then
  raise sqlstate 'PT409' using message='Driver atau kendaraan sudah memiliki trip yang menunggu atau berjalan.';
end
$$;

create or replace function public.bbm_post(p_source text,p_actor uuid,p_action text,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  membership text;
  catalog public.bbm_sheet_sync%rowtype;
  entry public.bbm_realizations%rowtype;
  snap public.iw29_snapshots%rowtype;
  unit_item jsonb;
  vehicle_item jsonb;
  driver_item jsonb;
  effective date;
  price numeric;
  high_price numeric;
  ref text := trim(coalesce(p_args->>'notif',''));
  order_no text := nullif(trim(coalesce(p_args->>'order','')),'');
  sap_state text := upper(trim(coalesce(p_args->>'sapStatus','')));
  sap_user_state text := upper(trim(p_args->>'sapUserStatus'));
  requester_name text := trim(p_args->>'requester');
  inferred_bbm boolean := false;
  sap_approved boolean;
  fuel_key text := trim(coalesce(p_args->>'fuel',''));
  day_at date := (p_args->>'day')::date;
  qty numeric := (p_args->>'liters')::numeric;
  decision text;
  kind text;
  assigned public.odo_trips%rowtype;
  workflow_admin boolean := public.bbm_workflow_admin(p_source,p_actor);
  current_wita date := (clock_timestamp() at time zone 'Asia/Makassar')::date;
begin
  select role into membership from public.iw29_members where user_id=p_actor;
  if not workflow_admin and (membership is null or (p_action<>'manual' and membership<>'reviewer')) then
    raise sqlstate 'PT403' using message='Peran akun tidak memberi akses untuk aksi BBM ini.';
  end if;
  if p_action not in ('manual','approve','complete') then
    raise sqlstate 'PT400' using message='Aksi realisasi tidak valid.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  if p_action<>'complete' then
    select * into entry from public.bbm_realizations where source=p_source and request_id=(p_args->>'requestId')::uuid;
    if found then
      if entry.actor_id<>p_actor then raise sqlstate 'PT409' using message='ID pengiriman sudah digunakan.'; end if;
      return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'already',true);
    end if;
  end if;
  select s.* into catalog from public.bbm_sheet_sync s join public.bbm_sheet_current c on s.id=c.sync_id
    where c.source=p_source;
  if not found then raise sqlstate 'PT409' using message='Master dan riwayat Sheets belum tersedia.'; end if;

  if p_action='complete' then
    select * into entry from public.bbm_realizations where source=p_source and id=(p_args->>'id')::uuid;
    if not found then raise sqlstate 'PT404' using message='Realisasi BBM tidak ditemukan.'; end if;
    if not workflow_admin and exists(select from public.bbm_requests where source=p_source and notif=entry.notif) then
      raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
    end if;
    if entry.sap_order is not distinct from order_no and entry.sap_status=sap_state
      and entry.sap_user_status is not distinct from sap_user_state and entry.origin='SAP' then
      return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'already',true);
    end if;
    if entry.status<>'SAP_MENYUSUL' or entry.revision is distinct from (p_args->>'revision')::integer then
      raise sqlstate 'PT409' using message='Realisasi sudah berubah. Muat ulang laporan.';
    end if;
    ref:=entry.notif;
  elsif p_action='approve' then
    if p_args->'delivered' is distinct from 'true'::jsonb then
      raise sqlstate 'PT400' using message='Konfirmasikan bahwa BBM sudah disalurkan.';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:'||p_source,0));
    select * into snap from public.iw29_candidates where source=p_source and snapshot_key=p_args->>'snapshot'
      and valid_notif;
    if not found then raise sqlstate 'PT409' using message='Kandidat BBM berubah atau tidak tersedia.'; end if;
    if public.iw29_has_completed_bbm(snap.data) then
      raise sqlstate 'PT409' using message='Penyaluran sudah selesai di SAP. Tinjau data impor bila diperlukan.';
    end if;
    ref:=snap.notif;
    select request_type into kind from public.bbm_requests where source=p_source and notif=ref;
    if kind is not null and not workflow_admin then
      raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
    end if;
    if kind is null and workflow_admin and p_args->>'workflow'='true'
      and public.iw29_request_kind(snap.data->>'description')='BBM_ONLY' then
      kind:='BBM_ONLY';
      inferred_bbm:=true;
    end if;
    if (kind is null and not snap.indication) or (p_args->>'workflow'='true' and kind is null) then
      raise sqlstate 'PT409' using message='Proses dan pilih jenis permintaan SAP terlebih dahulu.';
    end if;
    sap_state:=coalesce(nullif(snap.data->>'systemStatus',''),nullif(sap_state,''),snap.data->>'userStatus','');
    sap_user_state:=coalesce(snap.data->>'userStatus','');
    if p_args->>'workflow'='true' and length(trim(snap.data->>'reportedBy')) between 1 and 160 then
      requester_name:=trim(snap.data->>'reportedBy');
    end if;
    if coalesce(snap.data->>'order','') ~ '^[0-9]{5,20}$' then
      order_no:=snap.data->>'order';
    end if;
    if snap.status='SIAP' then
      fuel_key:=coalesce(snap.data->>'fuel','');
      qty:=(snap.data->>'liters')::numeric;
    end if;
  else
    sap_state:='';
    sap_user_state:=null;
    if exists(select from public.bbm_requests where source=p_source and notif=ref)
      or exists(select from public.iw29_candidates c where c.source=p_source and c.notif=ref and c.valid_notif
        and public.iw29_has_completed_bbm(c.data)) then
      raise sqlstate 'PT409' using message='Penyaluran notifikasi ini berasal dari data SAP.';
    end if;
  end if;

  if ref !~ '^[0-9]{6,20}$' or (order_no is not null and order_no !~ '^[0-9]{5,20}$')
    or (p_action='manual' and order_no is null)
    or (sap_state<>'' and sap_state !~ '^[A-Z0-9][A-Z0-9 /._-]{0,49}$')
    or (coalesce(sap_user_state,'')<>'' and sap_user_state !~ '^[A-Z0-9][A-Z0-9 /._-]{0,49}$') then
    raise sqlstate 'PT400' using message='Periksa nomor notifikasi, order, dan status SAP.';
  end if;
  if exists (select from public.bbm_sheet_rows where sync_id=catalog.id and
      (notif=ref or (order_no is not null and sap_order=order_no))) then
    raise sqlstate 'PT409' using message='Notifikasi atau order sudah tercatat pada salinan Google Sheets.';
  end if;
  if exists (select from public.bbm_realizations r where r.source=p_source and r.id is distinct from entry.id
      and (r.notif=ref or (order_no is not null and r.sap_order=order_no))) then
    raise sqlstate 'PT409' using message='Notifikasi atau order sudah tercatat pada realisasi Supabase.';
  end if;

  sap_approved := coalesce(sap_user_state,sap_state) ~ '(^|[[:space:]])APPR($|[[:space:]])'
    and coalesce(sap_user_state,sap_state) !~ '(^|[[:space:]])NOAP($|[[:space:]])';
  decision := case when p_action='manual' then 'TERCATAT'
    when order_no is not null and sap_approved then 'DISETUJUI' else 'SAP_MENYUSUL' end;
  if p_action='complete' then
    update public.bbm_realizations set sap_order=order_no,sap_status=sap_state,sap_user_status=sap_user_state,status=decision,
      updated_at=clock_timestamp(),updated_by=p_actor,revision=revision+1 where id=entry.id returning * into entry;
    return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision);
  end if;

  if day_at is null or day_at<date '2000-01-01' or day_at>current_wita
    or day_at < nullif(snap.data->>'day','')::date or qty is null or not (qty between 0.000001 and 1000000) then
    raise sqlstate 'PT400' using message='Periksa tanggal penyaluran WITA dan jumlah liter.';
  end if;
  select item into unit_item from jsonb_array_elements(catalog.catalog->'units') item
    where upper(item->>'unit')=upper(p_args->>'unit');
  if unit_item is null and p_action='approve' then
    select jsonb_build_object('unit',m.unit,'dept',m.dept) into unit_item
    from public.iw29_cost_centers m
    where m.cost_center=public.iw29_cost_center_code(snap.data->>'costCenter')
      and m.dept is not null and upper(m.unit)=upper(p_args->>'unit');
  end if;
  select item into vehicle_item from jsonb_array_elements(catalog.catalog->'vehicles') item
    where item->>'key'=p_args->>'vehicle';
  select item into driver_item from jsonb_array_elements(catalog.catalog->'drivers') item
    where upper(item->>'name')=upper(p_args->>'driver');
  if kind='POOL' then
    select * into assigned from public.odo_trips where source=p_source and bbm_notif=ref and status<>'CANCELLED';
    if assigned.id is null then
      raise sqlstate 'PT409' using message='Tugaskan driver dan kendaraan terlebih dahulu.';
    end if;
    select item into vehicle_item from jsonb_array_elements(catalog.catalog->'vehicles') item
      where item->>'key'=assigned.vehicle_id;
  end if;
  if unit_item is null or (kind is null and (vehicle_item is null or driver_item is null))
    or (kind='BBM_ONLY' and nullif(p_args->>'vehicle','') is not null and vehicle_item is null) then
    raise sqlstate 'PT400' using message='Pilih unit, kendaraan, dan pengemudi aktif dari master.';
  end if;
  select max((item->>'day')::date) into effective from jsonb_array_elements(catalog.catalog->'rates') item
    where upper(item->>'fuel')=upper(fuel_key) and (item->>'day')::date<=day_at;
  select min((item->>'rate')::numeric),max((item->>'rate')::numeric),min(item->>'fuel') into price,high_price,fuel_key
    from jsonb_array_elements(catalog.catalog->'rates') item where upper(item->>'fuel')=upper(fuel_key)
      and (item->>'day')::date=effective;
  if price is null or price<>high_price then
    raise sqlstate 'PT400' using message='Tarif aktif belum tersedia atau bertentangan pada tanggal berlaku yang sama.';
  end if;
  if inferred_bbm then
    insert into public.bbm_requests(source,notif,request_type,snapshot_key,processed_by)
      values(p_source,ref,kind,snap.snapshot_key,p_actor);
  end if;
  insert into public.bbm_realizations(source,request_id,actor_id,updated_by,version_snapshot,origin,status,day,sap_day,
    notif,sap_order,sap_status,sap_user_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,
    destination,odo_start,odo_end,note)
  values(p_source,(p_args->>'requestId')::uuid,p_actor,p_actor,snap.snapshot_key,
    case when p_action='manual' then 'Manual' else 'SAP' end,decision,day_at,nullif(snap.data->>'day','')::date,
    ref,order_no,sap_state,sap_user_state,requester_name,unit_item->>'unit',unit_item->>'dept',p_args->>'category',fuel_key,
    qty,price,effective,case when kind='POOL' then assigned.driver_name when kind is null then driver_item->>'name' end,
    coalesce(assigned.plate,vehicle_item->>'plate'),coalesce(vehicle_item->>'type',''),
    coalesce(assigned.destination,nullif(trim(p_args->>'destination'),'')),
    case when kind is null then (p_args->>'odoStart')::integer end,
    case when kind is null then (p_args->>'odoEnd')::integer end,coalesce(trim(p_args->>'note'),''))
  returning * into entry;
  return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'cost',entry.cost);
end
$$;

create or replace function public.bbm_request_state(p_source text,p_actor uuid,p_notif text)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  req public.bbm_requests%rowtype;
  t public.odo_trips%rowtype;
begin
  if not public.bbm_workflow_admin(p_source,p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
  end if;
  select * into req from public.bbm_requests where source=p_source and notif=p_notif;
  select * into t from public.odo_trips where source=p_source and bbm_notif=p_notif and status<>'CANCELLED';
  return jsonb_build_object('requestType',req.request_type,
    'suggestedRequestType',(select public.iw29_request_kind(c.data->>'description')
      from public.iw29_candidates c where c.source=p_source and c.notif=p_notif and c.valid_notif),
    'sapReview',(select w.sap_review from public.iw29_work_items w where w.source=p_source and w.notif=p_notif and w.valid_notif),
    'costCenterUnit',(select m.unit from public.iw29_candidates c
      join public.iw29_cost_centers m on m.cost_center=public.iw29_cost_center_code(c.data->>'costCenter')
      where c.source=p_source and c.notif=p_notif and c.valid_notif),
    'trip',case when t.id is not null then public.odo_trip_json(t) end,
    'realized',exists(select from public.bbm_realizations where source=p_source and notif=p_notif),
    'drivers',(select coalesce(jsonb_agg(jsonb_build_object('id',m.user_id,'name',m.driver_name,
      'busy',exists(select from public.odo_trips x where x.source=p_source and x.driver_id=m.user_id
        and x.status in ('WAITING','ACTIVE'))) order by m.driver_name),'[]'::jsonb)
      from public.odo_members m where m.source=p_source and m.active and m.driver_name is not null),
    'vehicles',(select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'plate',v.plate,
      'busy',exists(select from public.odo_trips x where x.source=p_source and x.vehicle_id=v.id
        and x.status in ('WAITING','ACTIVE'))) order by v.plate),'[]'::jsonb)
      from public.odo_vehicles(p_source) v));
end
$$;

create or replace function public.iw29_pipeline(
  p_source text, p_actor uuid, p_status text, p_notif text, p_stage text, p_offset integer, p_limit integer
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if not public.bbm_workflow_admin(p_source,p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
  end if;
  if p_status is null or p_status not in ('ALL','BBM','SIAP','SELESAI','TINJAU','OTHER')
    or p_notif is null or p_notif !~ '^[0-9]{0,20}$'
    or p_stage is null or p_stage not in ('ALL','NEW','WAITING','ACTIVE','ACTION','DONE')
    or p_offset is null or p_offset<0 or p_limit is null or p_limit not between 1 and 100 then
    raise sqlstate 'PT400' using message='Filter pipeline IW29 tidak valid.';
  end if;
  return (
    with matches as (
      select c.snapshot_key,c.exported_at,c.row_number,c.notif,c.valid_notif,c.status,c.indication,c.reason,c.data,
        c.request_type,c.sap_completed,c.sap_review,
        t.status as trip_status,coalesce(t.driver_name,r.driver) as driver,
        coalesce(t.plate,r.plate,sheet.plate) as plate,
        coalesce(r.status,case when c.sheets_recorded then 'SHEETS' else 'NOT_RECORDED' end) as fuel_status
      from public.iw29_work_items c
      left join public.bbm_requests q on q.source=c.source and q.notif=c.notif
      left join public.bbm_realizations r on r.source=c.source and r.notif=c.notif
      left join public.odo_trips t on t.source=c.source and t.bbm_notif=c.notif and t.status<>'CANCELLED'
      left join public.bbm_sheet_current sync on sync.source=c.source
      left join lateral (
        select s.plate from public.bbm_sheet_rows s where s.sync_id=sync.sync_id and s.notif=c.notif
        order by s.sheet_row limit 1
      ) sheet on true
      where c.source=p_source and c.valid_notif and c.notif like p_notif||'%'
        and case p_status
          when 'ALL' then true
          when 'BBM' then c.sap_completed or c.sap_review is not null or c.indication or public.iw29_request_kind(c.data->>'description') is not null or q.notif is not null or r.id is not null or sheet.plate is not null
          when 'OTHER' then not c.indication and not c.sap_completed and c.request_type is null
          when 'SELESAI' then c.sap_completed
          when 'TINJAU' then c.sap_review is not null or (not c.sap_completed and c.indication and c.status='TINJAU')
          else c.indication and c.status=p_status
        end
    ), stages as materialized (
      select m.*,
        case
          when m.trip_status='REVIEW' then 'REVIEW'
          when m.request_type='POOL' and m.trip_status is null and (m.sap_completed or m.fuel_status='NOT_RECORDED') then 'ASSIGN'
          when m.sap_review is not null then 'REVIEW_SAP'
          when not m.sap_completed and m.fuel_status='SAP_MENYUSUL' then 'COMPLETE_SAP'
          when m.request_type is null and m.fuel_status='NOT_RECORDED' and public.iw29_is_actionable(m.data->>'systemStatus') then 'CLASSIFY'
          else null
        end as next_action
      from matches m
    ), counted as (
      select count(*) as "ALL",count(*) filter (where next_action='CLASSIFY') as "NEW",
        count(*) filter (where trip_status='WAITING') as "WAITING",
        count(*) filter (where trip_status='ACTIVE') as "ACTIVE",
        count(*) filter (where next_action in ('REVIEW','REVIEW_SAP','COMPLETE_SAP','ASSIGN')) as "ACTION",
        count(*) filter (where next_action is null and trip_status is distinct from 'WAITING'
          and trip_status is distinct from 'ACTIVE') as "DONE"
      from stages
    ), page as (
      select s.* from stages s
      where case p_stage
        when 'ALL' then true
        when 'NEW' then s.next_action='CLASSIFY'
        when 'WAITING' then s.trip_status='WAITING'
        when 'ACTIVE' then s.trip_status='ACTIVE'
        when 'ACTION' then s.next_action in ('REVIEW','REVIEW_SAP','COMPLETE_SAP','ASSIGN')
        when 'DONE' then s.next_action is null and s.trip_status is distinct from 'WAITING'
          and s.trip_status is distinct from 'ACTIVE'
      end
      order by s.exported_at desc,s.row_number,s.snapshot_key
      offset p_offset limit p_limit
    )
    select jsonb_build_object('counts',to_jsonb(c),
      'rows',coalesce((select jsonb_agg(to_jsonb(p) order by p.exported_at desc,p.row_number,p.snapshot_key)
        from page p),'[]'::jsonb),
      'more',(to_jsonb(c)->>p_stage)::bigint>p_offset+p_limit)
    from counted c
  );
end
$$;

create or replace function public.bbm_report(p_source text,p_lane text,p_month date,p_dept text,p_fuel text,
  p_category text,p_offset integer,p_limit integer)
returns jsonb language sql stable security invoker set search_path = '' as $$
with picked as materialized (
  select s.id,s.captured_at,s.report_month
    from public.bbm_sheet_current c join public.bbm_sheet_sync s on s.id=c.sync_id where c.source=p_source
), bounds as (
  select p_month::date month_start,(p_month+interval '1 month')::date next_month,
    (p_month-interval '1 month')::date last_month,(p_month-interval '1 year')::date last_year,
    date_trunc('year',p_month::timestamp)::date year_start
), all_rows as not materialized (
  select h.legacy_id id,h.day,h.notif,h.sap_order,h.unit,h.dept,h.category,h.fuel,h.liters,h.cost,h.plate,
    h.sap_status,h.origin,null::text status,null::integer revision,h.sheet_row tie
  from public.bbm_sheet_rows h where p_lane in ('sheets','combined') and h.sync_id=(select id from picked)
  union all
  select n.id::text,n.day,n.notif,coalesce(n.sap_order,''),n.unit,n.dept,n.category,n.fuel,n.liters,n.cost,n.plate,
    n.sap_status,n.origin,n.status,n.revision,0
  from public.bbm_realizations n where n.source=p_source and (p_lane='pilot' or (p_lane='combined' and not exists(
    select from public.bbm_sheet_rows h where h.sync_id=(select id from picked)
      and (h.notif=n.notif or (h.sap_order<>'' and h.sap_order=n.sap_order))
  )))
), scope as materialized (
  select a.* from all_rows a cross join bounds b
    where (a.day>=least(b.last_month,b.year_start) and a.day<b.next_month
      or a.day>=b.last_year and a.day<(b.last_year+interval '1 month')::date)
      and (p_dept='' or a.dept=p_dept) and (p_fuel='' or a.fuel=p_fuel)
      and (p_category='' or a.category=p_category)
), month_rows as (
  select s.* from scope s cross join bounds b where s.day>=b.month_start and s.day<b.next_month
), totals as (
  select count(*) count,coalesce(sum(liters),0) liters,coalesce(sum(cost),0) cost
  from month_rows
), departments as (
  select dept name,count(*) count,sum(liters) liters,sum(cost) cost,
    coalesce(sum(liters) filter(where category='Dinas'),0) dinas,
    coalesce(sum(liters) filter(where category='Pribadi'),0) pribadi,
    coalesce(sum(liters) filter(where lower(fuel)='pertamax'),0) pertamax,
    coalesce(sum(liters) filter(where lower(fuel)='dexlite'),0) dexlite
  from month_rows group by dept
), periods as (
  select to_char(g,'YYYY-MM') as month
  from bounds b cross join lateral generate_series(b.year_start::timestamp,
    (b.year_start+interval '11 months')::timestamp,interval '1 month') g
), monthly as (
  select to_char(day,'YYYY-MM') as month,count(*) count,sum(liters) liters,sum(cost) cost,
    coalesce(sum(liters) filter(where lower(fuel)='pertamax'),0) pertamax,
    coalesce(sum(liters) filter(where lower(fuel)='dexlite'),0) dexlite
  from scope cross join bounds b where day>=b.year_start and day<b.next_month group by 1
), trend as (
  select p.month,coalesce(m.count,0) count,coalesce(m.liters,0) liters,coalesce(m.cost,0) cost,
    coalesce(m.pertamax,0) pertamax,coalesce(m.dexlite,0) dexlite,
    coalesce(m.liters-m.pertamax-m.dexlite,0) other,
    case when m.count is not null then m.liters/nullif(lag(m.liters) over(order by p.month),0)-1 end as mom
  from periods p left join monthly m using(month)
), unit_agg as (
  select case when grouping(s.unit)=1 then 'TOTAL PERIODE' else s.unit end name,
    grouping(s.unit)=1 total,
    sum(s.liters) filter(where s.day>=b.month_start and s.day<b.next_month) liters,
    sum(s.cost) filter(where s.day>=b.month_start and s.day<b.next_month) cost,
    sum(s.liters) filter(where s.day>=b.last_month and s.day<b.month_start) last_liters,
    sum(s.cost) filter(where s.day>=b.last_month and s.day<b.month_start) last_cost,
    sum(s.liters) filter(where s.day>=b.last_year and s.day<(b.last_year+interval '1 month')::date) year_liters,
    sum(s.cost) filter(where s.day>=b.last_year and s.day<(b.last_year+interval '1 month')::date) year_cost
  from scope s cross join bounds b group by grouping sets((s.unit),())
), units as (
  select name,total,coalesce(liters,0) liters,coalesce(cost,0) cost,last_liters,last_cost,year_liters,year_cost,
    case when last_liters is not null then coalesce(liters,0)-last_liters end mom_delta,
    coalesce(liters,0)/nullif(last_liters,0)-1 mom,coalesce(liters,0)/nullif(year_liters,0)-1 yoy
  from unit_agg where total or liters is not null or last_liters is not null or year_liters is not null
), details as (
  select * from month_rows order by day desc,tie desc,id limit least(greatest(p_limit,0),5000)
    offset greatest(p_offset,0)
), by_vehicle as (
  select coalesce(nullif(btrim(plate),''),'Tanpa kendaraan') plate, fuel,
    count(*) count,sum(liters) liters,sum(cost) cost,min(dept) dept,min(unit) unit
  from month_rows group by 1,2
), vehicles as (
  select plate,sum(count) count,sum(liters) liters,sum(cost) cost,min(dept) dept,min(unit) unit,
    (array_agg(fuel order by liters desc,fuel))[1] as "primaryFuel"
  from by_vehicle group by plate
), overlap as (
  select count(*) n from public.bbm_realizations r where r.source=p_source
    and exists(select from public.bbm_sheet_rows s where s.sync_id=(select id from picked)
      and (s.notif=r.notif or (s.sap_order<>'' and s.sap_order=r.sap_order)))
)
select jsonb_build_object(
  'summary',(select to_jsonb(t) from totals t),
  'departments',coalesce((select jsonb_agg(to_jsonb(d) order by d.name) from departments d),'[]'::jsonb),
  'units',coalesce((select jsonb_agg(to_jsonb(u)-'total' order by u.total,u.name) from units u),'[]'::jsonb),
  'trend',(select jsonb_agg(to_jsonb(t) order by t.month) from trend t),
  'rows',coalesce((select jsonb_agg(to_jsonb(d)-'tie' order by d.day desc,d.tie desc,d.id) from details d),'[]'::jsonb),
  'capturedAt',(select captured_at from picked),'overlap',(select n from overlap),
  'vehicles',case when p_lane='combined' then coalesce((select jsonb_agg(to_jsonb(v) order by v.cost desc,v.liters desc,v.plate) from vehicles v),'[]'::jsonb) end,
  'departmentsAvailable',coalesce((select jsonb_agg(distinct dept order by dept) from all_rows),'[]'::jsonb),
  'fuelsAvailable',coalesce((select jsonb_agg(distinct fuel order by fuel) from all_rows),'[]'::jsonb),
  'categoriesAvailable',coalesce((select jsonb_agg(distinct category order by category) from all_rows),'[]'::jsonb)
);
$$;

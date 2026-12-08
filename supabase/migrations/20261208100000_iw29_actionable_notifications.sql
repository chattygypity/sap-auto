create function public.iw29_is_actionable(p_status text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(upper(btrim(regexp_replace(p_status,'[[:space:]]+',' ','g')))='NOPR ORAS',false)
$$;

create function public.iw29_request_kind(p_description text)
returns text language sql immutable set search_path = '' as $$
  select case
    when upper(p_description) ~ '\m(BBM|BAHAN[[:space:]]+BAKAR|BHN[[:space:]]+BAKAR)\M' then 'BBM_ONLY'
    when upper(p_description) ~ '\mPERM(INTAAN)?[.]?[[:space:]]+(PELAYANAN[[:space:]]+)?(KENDARAAN|KENDAARAN|KEND)\M' then 'POOL'
  end
$$;

revoke all on function public.iw29_is_actionable(text),public.iw29_request_kind(text) from public,anon,authenticated;
grant execute on function public.iw29_is_actionable(text),public.iw29_request_kind(text) to service_role;

-- Preserve the history and follow-up actions of requests already processed.
create or replace view public.iw29_candidates with (security_invoker = true) as
select s.*
from public.iw29_snapshots s
where (not s.valid_notif or s.snapshot_key = (
  select h.snapshot_key from public.iw29_snapshots h
  where h.source=s.source and h.valid_notif and h.notif=s.notif
  order by h.exported_at desc,h.row_number,h.snapshot_key
  limit 1
)) and (
  public.iw29_is_actionable(s.data->>'systemStatus')
  or exists(select from public.bbm_requests q where q.source=s.source and q.notif=s.notif)
  or exists(select from public.bbm_realizations r where r.source=s.source and r.notif=s.notif)
);

alter table public.bbm_realizations add column sap_user_status text;
alter table public.odo_trips alter column destination drop not null;

drop function public.iw29_commit_import(uuid,uuid,text,date,timestamptz,jsonb);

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

  update public.iw29_imports set counts = totals || result_counts where id = receipt.id returning * into receipt;
  update public.iw29_uploads set import_id = receipt.id where id = p_upload;
  return to_jsonb(receipt) || jsonb_build_object('already', false);
end;
$$;

revoke all on function public.iw29_commit_import(uuid,uuid,text,date,timestamptz,jsonb,integer) from public,anon,authenticated;
grant execute on function public.iw29_commit_import(uuid,uuid,text,date,timestamptz,jsonb,integer) to service_role;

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
      or exists(select from public.bbm_realizations where source=p_source and notif=snap.notif) then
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
  if exists(select from public.bbm_realizations where source=p_source and notif=snap.notif)
     or exists(select from public.bbm_sheet_current c join public.bbm_sheet_rows r on r.sync_id=c.sync_id
       where c.source=p_source and r.notif=snap.notif) then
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
    if exists(select from public.bbm_requests where source=p_source and notif=ref) then
      raise sqlstate 'PT409' using message='Catat penyaluran dari notifikasi yang sudah diproses.';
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

create or replace function public.iw29_pipeline(
  p_source text, p_actor uuid, p_status text, p_notif text, p_stage text, p_offset integer, p_limit integer
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if not public.bbm_workflow_admin(p_source,p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
  end if;
  if p_status is null or p_status not in ('ALL','BBM','SIAP','TINJAU','OTHER')
    or p_notif is null or p_notif !~ '^[0-9]{0,20}$'
    or p_stage is null or p_stage not in ('ALL','NEW','WAITING','ACTIVE','ACTION','DONE')
    or p_offset is null or p_offset<0 or p_limit is null or p_limit not between 1 and 100 then
    raise sqlstate 'PT400' using message='Filter pipeline IW29 tidak valid.';
  end if;
  return (
    with matches as (
      select c.snapshot_key,c.exported_at,c.row_number,c.notif,c.valid_notif,c.status,c.indication,c.reason,c.data,
        coalesce(q.request_type,public.iw29_request_kind(c.data->>'description')) as request_type,
        t.status as trip_status,coalesce(t.driver_name,r.driver) as driver,
        coalesce(t.plate,r.plate,sheet.plate) as plate,
        coalesce(r.status,case when sheet.plate is not null then 'SHEETS' else 'NOT_RECORDED' end) as fuel_status
      from public.iw29_candidates c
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
          when 'BBM' then c.indication or public.iw29_request_kind(c.data->>'description') is not null or q.notif is not null or r.id is not null or sheet.plate is not null
          when 'OTHER' then not c.indication
          else c.indication and c.status=p_status
        end
    ), stages as materialized (
      select m.*,
        case
          when m.trip_status='REVIEW' then 'REVIEW'
          when m.fuel_status='SAP_MENYUSUL' then 'COMPLETE_SAP'
          when m.request_type='POOL' and m.trip_status is null and m.fuel_status='NOT_RECORDED' then 'ASSIGN'
          when m.request_type='BBM_ONLY' and m.fuel_status='NOT_RECORDED' then 'RECORD_FUEL'
          when m.request_type is null and m.fuel_status='NOT_RECORDED' then 'CLASSIFY'
          else null
        end as next_action
      from matches m
    ), counted as (
      select count(*) as "ALL",count(*) filter (where next_action='CLASSIFY') as "NEW",
        count(*) filter (where trip_status='WAITING') as "WAITING",
        count(*) filter (where trip_status='ACTIVE') as "ACTIVE",
        count(*) filter (where next_action in ('REVIEW','COMPLETE_SAP','ASSIGN','RECORD_FUEL')) as "ACTION",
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
        when 'ACTION' then s.next_action in ('REVIEW','COMPLETE_SAP','ASSIGN','RECORD_FUEL')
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

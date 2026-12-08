alter table public.iw29_cost_centers add column dept text check (dept is null or length(btrim(dept)) > 0);

create function public.iw29_cost_center_code(p_code text)
returns text language sql immutable strict set search_path = '' as $$
  select regexp_replace(regexp_replace(btrim(p_code),'\.0+$',''),'^0+([0-9])','\1')
$$;

revoke all on function public.iw29_cost_center_code(text) from public, anon, authenticated;
grant execute on function public.iw29_cost_center_code(text) to service_role;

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

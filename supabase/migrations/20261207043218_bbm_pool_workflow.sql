create table public.bbm_requests (
  source text not null,
  notif text not null check (notif ~ '^[0-9]{6,20}$'),
  request_type text not null check (request_type in ('POOL','BBM_ONLY')),
  snapshot_key text not null,
  processed_by uuid not null references auth.users(id),
  processed_at timestamptz not null default now(),
  primary key (source,notif),
  foreign key (source,snapshot_key) references public.iw29_snapshots(source,snapshot_key)
);
alter table public.bbm_requests enable row level security;
revoke all on public.bbm_requests from public,anon,authenticated;
grant select,insert,update on public.bbm_requests to service_role;

alter table public.odo_trips
  alter column start_at drop not null,
  drop constraint odo_trips_status_check,
  add column bbm_notif text,
  add column assignment_id uuid,
  add column assigned_at timestamptz,
  add column distance_km integer generated always as (final_end-final_start) stored,
  add foreign key (source,bbm_notif) references public.bbm_requests(source,notif),
  add foreign key (source,assignment_id) references public.odo_assignments(source,id),
  add check ((bbm_notif is null)=(assignment_id is null) and (bbm_notif is null)=(assigned_at is null)),
  add constraint odo_trips_status_check check (status in ('WAITING','ACTIVE','REVIEW','VERIFIED','CANCELLED')),
  add check (status in ('WAITING','CANCELLED') or start_at is not null);
create unique index odo_trip_pool_notif on public.odo_trips(source,bbm_notif)
  where bbm_notif is not null and status<>'CANCELLED';
drop index public.odo_trip_active_driver;
drop index public.odo_trip_active_vehicle;
create unique index odo_trip_active_driver on public.odo_trips(source,driver_id)
  where status in ('WAITING','ACTIVE');
create unique index odo_trip_active_vehicle on public.odo_trips(source,vehicle_id)
  where status in ('WAITING','ACTIVE');

alter table public.odo_photos add column captured_by uuid references auth.users(id);
alter table public.odo_trip_events drop constraint odo_trip_events_action_check,
  add check (action in ('review','cancel','manual_start','manual_end')),
  add column observed_at timestamptz;

alter table public.bbm_realizations
  alter column driver drop not null,
  alter column plate drop not null,
  alter column vehicle_type drop not null,
  alter column destination drop not null;

create function public.bbm_workflow_admin(p_source text,p_actor uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select from public.odo_members
    where source=p_source and user_id=p_actor and admin and active)
$$;

create function public.bbm_request_state(p_source text,p_actor uuid,p_notif text)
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

create function public.bbm_process_request(p_source text,p_actor uuid,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  snap public.iw29_snapshots%rowtype;
  t public.odo_trips%rowtype;
  kind text := p_args->>'requestType';
  driver uuid := (p_args->>'driverId')::uuid;
  vehicle text := p_args->>'vehicleId';
  dest text := trim(coalesce(p_args->>'destination',''));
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
    if kind='POOL' and t.driver_id=driver and t.vehicle_id=vehicle and t.destination=dest then
      return public.bbm_request_state(p_source,p_actor,snap.notif);
    end if;
    raise sqlstate 'PT409' using message='Notifikasi sudah memiliki penugasan.';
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
    if driver_label is null or plate_no is null or length(dest) not between 1 and 120 then
      raise sqlstate 'PT400' using message='Pilih driver aktif, kendaraan, dan isi tujuan.';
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

create function public.odo_pool_manual(p_source text,p_actor uuid,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  t public.odo_trips%rowtype;
  phase text := p_args->>'stage';
  taken timestamptz := (p_args->>'at')::timestamptz;
  km integer := (p_args->>'km')::integer;
  reason text := trim(coalesce(p_args->>'reason',''));
begin
  if not public.bbm_workflow_admin(p_source,p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Sarana BBM diperlukan.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  select * into t from public.odo_trips where source=p_source and id=(p_args->>'tripId')::uuid and bbm_notif is not null;
  if not found then raise sqlstate 'PT404' using message='Trip pool tidak ditemukan.'; end if;
  if t.revision is distinct from (p_args->>'revision')::integer then
    raise sqlstate 'PT409' using message='Trip sudah berubah. Muat ulang detail.';
  end if;
  if phase is null or phase not in ('start','end') or taken is null
    or taken>clock_timestamp()+interval '5 minutes' or taken<t.assigned_at
    or km is null or km not between 0 and 99999999 or length(reason) not between 1 and 250 then
    raise sqlstate 'PT400' using message='Periksa waktu, angka odometer, dan alasan.';
  end if;
  if phase='start' and t.status='WAITING' then
    update public.odo_trips set start_at=taken,final_start=km,status='ACTIVE',revision=revision+1
      where source=p_source and id=t.id returning * into t;
  elsif phase='end' and t.status='ACTIVE' and taken>=t.start_at and (t.final_start is null or km>=t.final_start) then
    update public.odo_trips set end_at=taken,final_end=km,
      status=case when final_start is null then 'REVIEW' else 'VERIFIED' end,revision=revision+1
      where source=p_source and id=t.id returning * into t;
  else
    raise sqlstate 'PT409' using message='Tahap trip atau angka akhir tidak sesuai.';
  end if;
  insert into public.odo_trip_events(source,trip_id,revision,actor_id,action,reason,odo_start,odo_end,observed_at)
    values(p_source,t.id,t.revision,p_actor,'manual_'||phase,reason,t.final_start,t.final_end,taken);
  return public.odo_trip_json(t);
end
$$;

revoke all on function public.bbm_workflow_admin(text,uuid),public.bbm_request_state(text,uuid,text),
  public.bbm_process_request(text,uuid,jsonb),public.odo_pool_manual(text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.bbm_workflow_admin(text,uuid),public.bbm_request_state(text,uuid,text),
  public.bbm_process_request(text,uuid,jsonb),public.odo_pool_manual(text,uuid,jsonb) to service_role;

create or replace function public.odo_trip_json(t public.odo_trips)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id',t.id,'driverId',t.driver_id,'driverName',t.driver_name,'vehicleId',t.vehicle_id,
    'plate',t.plate,'destination',t.destination,'status',t.status,'notif',t.bbm_notif,'assignedAt',t.assigned_at,'startAt',t.start_at,'endAt',t.end_at,
    'finalStart',t.final_start,'finalEnd',t.final_end,'distance',t.distance_km,'revision',t.revision)
  || coalesce((select jsonb_object_agg(p.stage,
      jsonb_build_object('at',p.captured_at,'status','MANUAL','hasContext',p.context_digest is not null)
      || case when a.status is null then '{}'::jsonb else jsonb_build_object('ai',jsonb_build_object(
        'status',case when a.status='RUNNING' and a.lease_until<=now() then 'FAILED' else a.status end,
        'model',a.model,'read',a.result,'completedAt',a.completed_at)) end)
    from public.odo_photos p left join public.odo_ai_reads a using(source,trip_id,stage)
    where p.source=t.source and p.trip_id=t.id and p.stored_at is not null),'{}'::jsonb)
$$;

create or replace function public.odo_state(p_source text,p_actor uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
  driver uuid := case when member.driver_name is not null then member.user_id end;
  result jsonb;
begin
  select jsonb_build_object(
    'actor',jsonb_build_object('id',driver,'name',coalesce(member.driver_name,'Admin'),'admin',member.admin),
    'vehicles',coalesce((select jsonb_agg(v) from public.odo_vehicles(p_source) v),'[]'::jsonb),
    'assignments',coalesce((select jsonb_agg(public.odo_assignment_json(a) order by a.created_at desc) from (
      select a0.* from public.odo_assignments a0
      where a0.source=p_source and a0.driver_id=driver and not exists
        (select from public.odo_trips t where t.source=p_source and t.assignment_id=a0.id)
      order by (status='PENDING' or (status='APPROVED' and expires_at>now())) desc,created_at desc limit 100
    ) a),'[]'::jsonb),
    'pendingTrip',(select public.odo_trip_json(t) from public.odo_trips t
      where source=p_source and driver_id=driver and status='WAITING'),
    'active',(select public.odo_trip_json(t) from public.odo_trips t
      where source=p_source and driver_id=driver and status='ACTIVE'),
    'trips',coalesce((select jsonb_agg(public.odo_trip_json(t) order by t.start_at desc) from (
      select * from public.odo_trips where source=p_source and driver_id=driver and status not in ('ACTIVE','WAITING')
      order by start_at desc limit 30
    ) t),'[]'::jsonb))
  into result;
  if not member.admin then return result; end if;
  return result || jsonb_build_object(
    'drivers',coalesce((select jsonb_agg(jsonb_build_object('id',user_id,'name',driver_name) order by driver_name)
      from public.odo_members where source=p_source and active and driver_name is not null),'[]'::jsonb),
    'requests',coalesce((select jsonb_agg(public.odo_assignment_json(a) order by a.created_at) from public.odo_assignments a
      where source=p_source and status='PENDING'),'[]'::jsonb),
    'adminAssignments',coalesce((select jsonb_agg(public.odo_assignment_json(a) order by a.created_at desc) from (
      select * from public.odo_assignments where source=p_source and
        ((status='APPROVED' and expires_at>now()) or status='CANCELLED')
      order by (status='APPROVED') desc,created_at desc limit 150
    ) a),'[]'::jsonb),
    'adminTrips',coalesce((select jsonb_agg(public.odo_trip_json(t) order by coalesce(t.start_at,t.assigned_at) desc) from (
      select * from public.odo_trips where source=p_source and status in ('WAITING','ACTIVE','REVIEW')
      union all
      (select * from public.odo_trips where source=p_source and status='VERIFIED' order by start_at desc limit 30)
    ) t),'[]'::jsonb));
end
$$;

create or replace function public.odo_capture(p_source text,p_actor uuid,p_args jsonb,p_commit boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
  t public.odo_trips%rowtype;
  photo public.odo_photos%rowtype;
  trip uuid := (p_args->>'tripId')::uuid;
  upload uuid := (p_args->>'uploadId')::uuid;
  phase text := p_args->>'stage';
  taken timestamptz := (p_args->>'at')::timestamptz;
  vehicle text := p_args->>'vehicleId';
  dest text := trim(coalesce(p_args->>'destination',''));
  hash text := p_args->>'digest';
  panel_hash text := p_args->>'contextDigest';
  plate_no text;
begin
  if taken is null or taken>clock_timestamp()+interval '5 minutes' or phase not in ('start','end') then
    raise sqlstate 'PT400' using message='Periksa jam HP dan tahap foto.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  select * into t from public.odo_trips where source=p_source and id=trip;
  if t.bbm_notif is null and member.driver_name is null then
    raise sqlstate 'PT403' using message='Akun driver Odometer diperlukan.';
  end if;
  if t.driver_id is not null and t.driver_id<>p_actor and not (t.bbm_notif is not null and member.admin) then
    raise sqlstate 'PT404' using message='Perjalanan tidak ditemukan.';
  end if;
  if t.status='CANCELLED' then raise sqlstate 'PT409' using message='Perjalanan sudah dibatalkan.'; end if;
  if t.bbm_notif is not null then
    if taken<t.assigned_at or (phase='end' and (t.start_at is null or taken<t.start_at)) then
      raise sqlstate 'PT409' using message='Waktu foto tidak sesuai dengan tahap penugasan.';
    end if;
    if exists(select from public.odo_trip_events e where e.source=p_source and e.trip_id=trip
      and e.action='manual_'||phase) then
      raise sqlstate 'PT409' using message='Tahap ini sudah dicatat secara manual.';
    end if;
  end if;
  if t.id is null then
    if phase<>'start' or p_commit then raise sqlstate 'PT409' using message='Kirim foto awal lebih dulu.'; end if;
    select v.plate into plate_no from public.odo_vehicles(p_source) v where v.id=vehicle;
    if plate_no is null or length(dest) not between 1 and 120 then
      raise sqlstate 'PT400' using message='Pilih kendaraan aktif dan isi tujuan.';
    end if;
    if not exists (select from public.odo_assignments a where a.source=p_source and a.driver_id=p_actor and a.vehicle_id=vehicle
      and a.status in ('APPROVED','CANCELLED') and a.approved_at<=taken and taken<a.expires_at
      and (a.cancelled_at is null or taken<a.cancelled_at)) then
      raise sqlstate 'PT403' using message='Kendaraan belum ditugaskan untuk waktu keberangkatan ini.';
    end if;
    if exists (select from public.odo_trips x where x.source=p_source and x.status<>'CANCELLED'
      and (x.driver_id=p_actor or x.vehicle_id=vehicle) and (x.end_at is null or x.end_at>taken)) then
      raise sqlstate 'PT409' using message='Driver atau kendaraan memiliki perjalanan yang bertumpang tindih.';
    end if;
    insert into public.odo_trips(source,id,driver_id,driver_name,vehicle_id,plate,destination,start_at)
    values(p_source,trip,p_actor,member.driver_name,vehicle,plate_no,dest,taken) returning * into t;
  end if;
  select * into photo from public.odo_photos where source=p_source and trip_id=trip and stage=phase;
  if photo.upload_id is not null then
    if photo.upload_id<>upload or photo.digest<>hash or photo.context_digest is distinct from panel_hash
      or photo.captured_at<>taken or (photo.captured_by is not null and photo.captured_by<>p_actor)
      or (t.bbm_notif is null and phase='start' and (t.vehicle_id<>vehicle or t.destination<>dest)) then
      raise sqlstate 'PT409' using message='Tahap ini sudah memiliki foto yang berbeda.';
    end if;
    if photo.stored_at is not null then return jsonb_build_object('complete',true,'trip',public.odo_trip_json(t)); end if;
  elsif p_commit then
    raise sqlstate 'PT409' using message='Ulangi pengiriman foto.';
  else
    if t.bbm_notif is not null and t.status<>(case when phase='start' then 'WAITING' else 'ACTIVE' end) then
      raise sqlstate 'PT409' using message='Tahap trip sudah berubah.';
    end if;
    if phase='end' and (taken<t.start_at or (t.final_start is null and not exists (select from public.odo_photos p
      where p.source=p_source and p.trip_id=trip and p.stage='start' and p.stored_at is not null))) then
      raise sqlstate 'PT409' using message='Foto awal harus terkirim dan waktu akhir harus sesuai.';
    end if;
    if phase='end' and exists (select from public.odo_photos p where p.source=p_source and p.trip_id=trip and p.stage='start'
      and (hash in (p.digest,p.context_digest) or panel_hash in (p.digest,p.context_digest))) then
      raise sqlstate 'PT400' using message='Ambil foto akhir yang baru.';
    end if;
    if exists (select from public.odo_photos where upload_id=upload) then
      raise sqlstate 'PT409' using message='ID unggahan sudah dipakai.';
    end if;
    insert into public.odo_photos(source,trip_id,stage,upload_id,captured_at,digest,context_digest,captured_by)
    values(p_source,trip,phase,upload,taken,hash,panel_hash,p_actor);
  end if;
  if not p_commit then return jsonb_build_object('complete',false); end if;
  update public.odo_photos set stored_at=clock_timestamp() where source=p_source and trip_id=trip and stage=phase;
  update public.odo_trips set revision=revision+1,end_at=case when phase='end' then taken else end_at end,
    start_at=case when phase='start' and bbm_notif is not null then taken else start_at end,
    status=case when phase='end' then 'REVIEW' else 'ACTIVE' end where source=p_source and id=trip returning * into t;
  return jsonb_build_object('complete',true,'trip',public.odo_trip_json(t));
exception when unique_violation then
  raise sqlstate 'PT409' using message='Perjalanan atau foto sudah terdaftar. Segarkan dan periksa antrean.';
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
    if entry.sap_order is not distinct from order_no and entry.sap_status=sap_state and entry.origin='SAP' then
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
    if (kind is null and not snap.indication) or (p_args->>'workflow'='true' and kind is null) then
      raise sqlstate 'PT409' using message='Proses dan pilih jenis permintaan SAP terlebih dahulu.';
    end if;
    if snap.status='SIAP' then
      order_no:=nullif(snap.data->>'order','');
      sap_state:=coalesce(snap.data->>'userStatus','');
      fuel_key:=coalesce(snap.data->>'fuel','');
      qty:=(snap.data->>'liters')::numeric;
    end if;
  else
    sap_state:='';
    if exists(select from public.bbm_requests where source=p_source and notif=ref) then
      raise sqlstate 'PT409' using message='Catat penyaluran dari notifikasi yang sudah diproses.';
    end if;
  end if;

  if ref !~ '^[0-9]{6,20}$' or (order_no is not null and order_no !~ '^[0-9]{5,20}$')
    or (p_action='manual' and order_no is null)
    or (sap_state<>'' and sap_state !~ '^[A-Z0-9][A-Z0-9 /._-]{0,49}$') then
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

  sap_approved := sap_state ~ '(^|[[:space:]])APPR($|[[:space:]])'
    and sap_state !~ '(^|[[:space:]])NOAP($|[[:space:]])';
  decision := case when p_action='manual' then 'TERCATAT'
    when order_no is not null and sap_approved then 'DISETUJUI' else 'SAP_MENYUSUL' end;
  if p_action='complete' then
    update public.bbm_realizations set sap_order=order_no,sap_status=sap_state,status=decision,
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
  insert into public.bbm_realizations(source,request_id,actor_id,updated_by,version_snapshot,origin,status,day,sap_day,
    notif,sap_order,sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,
    destination,odo_start,odo_end,note)
  values(p_source,(p_args->>'requestId')::uuid,p_actor,p_actor,snap.snapshot_key,
    case when p_action='manual' then 'Manual' else 'SAP' end,decision,day_at,nullif(snap.data->>'day','')::date,
    ref,order_no,sap_state,trim(p_args->>'requester'),unit_item->>'unit',unit_item->>'dept',p_args->>'category',fuel_key,
    qty,price,effective,case when kind='POOL' then assigned.driver_name when kind is null then driver_item->>'name' end,
    coalesce(assigned.plate,vehicle_item->>'plate'),coalesce(vehicle_item->>'type',''),
    coalesce(assigned.destination,nullif(trim(p_args->>'destination'),'')),
    case when kind is null then (p_args->>'odoStart')::integer end,
    case when kind is null then (p_args->>'odoEnd')::integer end,coalesce(trim(p_args->>'note'),''))
  returning * into entry;
  return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'cost',entry.cost);
end
$$;

create or replace function public.bbm_pilot_report(p_source text,p_month date,p_dept text,p_fuel text,
  p_category text,p_offset integer,p_limit integer)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with report as materialized (
    select public.bbm_report(p_source,'pilot',p_month,p_dept,p_fuel,p_category,p_offset,p_limit) as payload
  )
  select report.payload || jsonb_build_object('rows',coalesce((
    select jsonb_agg(entry.item || jsonb_build_object('request_type',q.request_type,'odo_start',coalesce(t.final_start,r.odo_start),
      'odo_end',coalesce(t.final_end,r.odo_end),'distance_km',t.distance_km,
      'odo_trip_id',coalesce(t.id,r.odo_trip_id),'odo_trip_revision',coalesce(t.revision,r.odo_trip_revision)) order by entry.position)
    from jsonb_array_elements(report.payload->'rows') with ordinality entry(item,position)
    join public.bbm_realizations r on r.source=p_source and r.id=(entry.item->>'id')::uuid
    left join public.bbm_requests q on q.source=r.source and q.notif=r.notif
    left join public.odo_trips t on t.source=q.source and t.bbm_notif=q.notif and t.status<>'CANCELLED'
  ), '[]'::jsonb))
  from report;
$$;

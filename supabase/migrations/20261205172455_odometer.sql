create table public.odo_members (
  source text not null,
  user_id uuid not null references auth.users(id),
  driver_name text check (length(trim(driver_name)) between 1 and 160),
  admin boolean not null default false,
  active boolean not null default true,
  primary key (source, user_id),
  check (driver_name is not null or admin)
);

create unique index odo_driver_name on public.odo_members (source, upper(trim(driver_name))) where active;

create table public.odo_assignments (
  source text not null,
  id uuid not null,
  driver_id uuid not null,
  vehicle_id text not null,
  plate text not null,
  status text not null check (status in ('PENDING','APPROVED','REJECTED','CANCELLED')),
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  expires_at timestamptz,
  decided_by uuid references auth.users(id),
  note text,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users(id),
  cancel_reason text,
  primary key (source,id),
  foreign key (source,driver_id) references public.odo_members(source,user_id)
);

create index odo_assignments_driver on public.odo_assignments (source,driver_id,created_at desc);

create table public.odo_trips (
  source text not null,
  id uuid not null,
  driver_id uuid not null,
  driver_name text not null,
  vehicle_id text not null,
  plate text not null,
  destination text not null check (length(destination) between 1 and 120),
  start_at timestamptz not null,
  end_at timestamptz check (end_at >= start_at),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','REVIEW','VERIFIED','CANCELLED')),
  final_start integer,
  final_end integer,
  revision integer not null default 1,
  primary key (source,id),
  foreign key (source,driver_id) references public.odo_members(source,user_id),
  check (final_start >= 0 and final_end between final_start and 99999999),
  check (status <> 'VERIFIED' or (end_at is not null and final_start is not null and final_end is not null))
);

create index odo_trips_driver on public.odo_trips (source,driver_id,start_at desc);
create index odo_trips_vehicle on public.odo_trips (source,vehicle_id,start_at desc) where status <> 'CANCELLED';
create unique index odo_trip_active_driver on public.odo_trips (source,driver_id) where status = 'ACTIVE';
create unique index odo_trip_active_vehicle on public.odo_trips (source,vehicle_id) where status = 'ACTIVE';

create table public.odo_photos (
  source text not null,
  trip_id uuid not null,
  stage text not null check (stage in ('start','end')),
  upload_id uuid not null unique,
  captured_at timestamptz not null,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  context_digest text check (context_digest ~ '^[0-9a-f]{64}$'),
  stored_at timestamptz,
  primary key (source,trip_id,stage),
  foreign key (source,trip_id) references public.odo_trips(source,id)
);

create table public.odo_trip_events (
  source text not null,
  trip_id uuid not null,
  revision integer not null,
  actor_id uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  action text not null check (action in ('review','cancel')),
  reason text not null check (length(reason) between 1 and 250),
  odo_start integer,
  odo_end integer,
  primary key (source,trip_id,revision),
  foreign key (source,trip_id) references public.odo_trips(source,id)
);

alter table public.odo_members enable row level security;
alter table public.odo_assignments enable row level security;
alter table public.odo_trips enable row level security;
alter table public.odo_photos enable row level security;
alter table public.odo_trip_events enable row level security;
revoke all on public.odo_members,public.odo_assignments,public.odo_trips,public.odo_photos,public.odo_trip_events
  from public,anon,authenticated;
grant select on public.odo_members to service_role;
grant select,insert,update on public.odo_assignments,public.odo_trips,public.odo_photos to service_role;
grant select,insert on public.odo_trip_events to service_role;

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('odo-private','odo-private',false,1500000,array['image/png']);

create function public.odo_actor(p_source text,p_actor uuid)
returns public.odo_members language plpgsql stable security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype;
begin
  select * into member from public.odo_members where source=p_source and user_id=p_actor and active;
  if not found then
    raise sqlstate 'PT403' using message='Akun belum terdaftar sebagai driver atau admin Odometer.';
  end if;
  return member;
end
$$;

create function public.odo_vehicles(p_source text)
returns table(id text,plate text) language sql stable security invoker set search_path = '' as $$
  select item->>'key',item->>'plate'
  from public.bbm_sheet_current c join public.bbm_sheet_sync s on s.id=c.sync_id
  cross join lateral jsonb_array_elements(s.catalog->'vehicles') item
  where c.source=p_source
  order by item->>'plate'
$$;

create function public.odo_assignment_json(a public.odo_assignments)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id',a.id,'driverId',a.driver_id,'vehicleId',a.vehicle_id,'plate',a.plate,
    'driverName',(select m.driver_name from public.odo_members m where m.source=a.source and m.user_id=a.driver_id),
    'status',a.status,'expiresAt',a.expires_at,'note',a.note,'cancelledAt',a.cancelled_at,'cancelReason',a.cancel_reason)
$$;

create function public.odo_trip_json(t public.odo_trips)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id',t.id,'driverId',t.driver_id,'driverName',t.driver_name,'vehicleId',t.vehicle_id,
    'plate',t.plate,'destination',t.destination,'status',t.status,'startAt',t.start_at,'endAt',t.end_at,
    'finalStart',t.final_start,'finalEnd',t.final_end,'distance',t.final_end-t.final_start,'revision',t.revision)
  || coalesce((select jsonb_object_agg(p.stage,jsonb_build_object('at',p.captured_at,'status','MANUAL',
      'hasContext',p.context_digest is not null))
    from public.odo_photos p where p.source=t.source and p.trip_id=t.id and p.stored_at is not null),'{}'::jsonb)
$$;

create function public.odo_state(p_source text,p_actor uuid)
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
      select * from public.odo_assignments
      where source=p_source and driver_id=driver
      order by (status='PENDING' or (status='APPROVED' and expires_at>now())) desc,created_at desc limit 100
    ) a),'[]'::jsonb),
    'active',(select public.odo_trip_json(t) from public.odo_trips t
      where source=p_source and driver_id=driver and status='ACTIVE'),
    'trips',coalesce((select jsonb_agg(public.odo_trip_json(t) order by t.start_at desc) from (
      select * from public.odo_trips where source=p_source and driver_id=driver and status<>'ACTIVE'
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
    'adminTrips',coalesce((select jsonb_agg(public.odo_trip_json(t) order by t.start_at desc) from (
      select * from public.odo_trips where source=p_source and status in ('ACTIVE','REVIEW')
      union all
      (select * from public.odo_trips where source=p_source and status='VERIFIED' order by start_at desc limit 30)
    ) t),'[]'::jsonb));
end
$$;

create function public.odo_action(p_source text,p_actor uuid,p_action text,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
  a public.odo_assignments%rowtype;
  t public.odo_trips%rowtype;
  action_id uuid := (p_args->>'id')::uuid;
  driver uuid;
  vehicle text := p_args->>'vehicleId';
  plate_no text;
  decision text := p_args->>'decision';
  reason text := trim(coalesce(p_args->>'reason',''));
  hours integer := (p_args->>'hours')::integer;
  start_km integer := (p_args->>'start')::integer;
  end_km integer := (p_args->>'end')::integer;
  stamp timestamptz;
begin
  if p_action in ('assignVehicle','decideAssignment','review','cancel') and not member.admin then
    raise sqlstate 'PT403' using message='Akses admin Odometer diperlukan.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  stamp := clock_timestamp();
  if p_action in ('requestVehicle','assignVehicle') then
    driver := case when p_action='requestVehicle' then p_actor else (p_args->>'driverId')::uuid end;
    if not exists (select from public.odo_members where source=p_source and user_id=driver and active and driver_name is not null) then
      raise sqlstate 'PT403' using message='Pilih akun driver Odometer yang aktif.';
    end if;
    select v.plate into plate_no from public.odo_vehicles(p_source) v where v.id=vehicle;
    if not found then raise sqlstate 'PT400' using message='Pilih kendaraan aktif dari master BBM.'; end if;
    select * into a from public.odo_assignments where source=p_source and id=action_id;
    if found then
      if a.driver_id<>driver or a.vehicle_id<>vehicle then
        raise sqlstate 'PT409' using message='ID penugasan sudah dipakai.';
      end if;
      return public.odo_assignment_json(a);
    end if;
    select * into a from public.odo_assignments where source=p_source and driver_id=driver and vehicle_id=vehicle
      and (status='PENDING' or (status='APPROVED' and expires_at>stamp))
      order by (status='APPROVED') desc,created_at desc limit 1;
    if found and (a.status='APPROVED' or p_action='requestVehicle') then return public.odo_assignment_json(a); end if;
    if a.id is null then
      insert into public.odo_assignments(source,id,driver_id,vehicle_id,plate,status,created_at)
      values(p_source,action_id,driver,vehicle,plate_no,'PENDING',stamp) returning * into a;
    end if;
    if p_action='requestVehicle' then return public.odo_assignment_json(a); end if;
    decision := 'APPROVED';
  elsif p_action in ('decideAssignment','cancelAssignment') then
    select * into a from public.odo_assignments where source=p_source and id=action_id
      and (member.admin or driver_id=p_actor);
    if not found then raise sqlstate 'PT404' using message='Penugasan tidak ditemukan.'; end if;
  end if;

  if p_action in ('assignVehicle','decideAssignment') then
    if decision not in ('APPROVED','REJECTED') or decision is null then
      raise sqlstate 'PT400' using message='Keputusan penugasan tidak valid.';
    end if;
    if a.status=decision then return public.odo_assignment_json(a); end if;
    if a.status<>'PENDING' then raise sqlstate 'PT409' using message='Pengajuan sudah diputuskan.'; end if;
    if decision='APPROVED' and (hours is null or hours not between 1 and 168) then
      raise sqlstate 'PT400' using message='Durasi penugasan harus 1–168 jam.';
    end if;
    if decision='APPROVED' and (not exists (select from public.odo_members
      where source=p_source and user_id=a.driver_id and active and driver_name is not null)
      or not exists (select from public.odo_vehicles(p_source) v where v.id=a.vehicle_id)) then
      raise sqlstate 'PT409' using message='Driver atau kendaraan sudah tidak aktif.';
    end if;
    update public.odo_assignments set status=decision,decided_by=p_actor,note=p_args->>'note',
      approved_at=case when decision='APPROVED' then stamp end,
      expires_at=case when decision='APPROVED' then stamp+make_interval(hours=>hours) end
    where source=p_source and id=a.id returning * into a;
    return public.odo_assignment_json(a);
  end if;
  if p_action='cancelAssignment' then
    if a.status='CANCELLED' then return public.odo_assignment_json(a); end if;
    if a.status<>'PENDING' and (a.status<>'APPROVED' or a.expires_at<=stamp) then
      raise sqlstate 'PT409' using message='Penugasan sudah berakhir.';
    end if;
    if length(reason) not between 1 and 250 then raise sqlstate 'PT400' using message='Isi alasan pembatalan.'; end if;
    update public.odo_assignments set status='CANCELLED',cancelled_at=stamp,cancelled_by=p_actor,cancel_reason=reason
    where source=p_source and id=a.id returning * into a;
    return public.odo_assignment_json(a);
  end if;

  if p_action not in ('review','cancel') then raise sqlstate 'PT400' using message='Aksi tidak dikenal.'; end if;
  select * into t from public.odo_trips where source=p_source and id=action_id;
  if not found then raise sqlstate 'PT404' using message='Perjalanan tidak ditemukan.'; end if;
  if (p_action='cancel' and t.status='CANCELLED') or
     (p_action='review' and t.status='VERIFIED' and t.final_start=start_km and t.final_end=end_km) then
    return public.odo_trip_json(t);
  end if;
  if t.revision is distinct from (p_args->>'revision')::integer then
    raise sqlstate 'PT409' using message='Perjalanan sudah berubah. Segarkan dan periksa lagi.';
  end if;
  if length(reason) not between 1 and 250 then raise sqlstate 'PT400' using message='Isi alasan tinjauan.'; end if;
  if p_action='review' then
    if t.status not in ('REVIEW','VERIFIED') then raise sqlstate 'PT409' using message='Perjalanan memerlukan dua foto.'; end if;
    if start_km is null or end_km is null or start_km<0 or end_km not between start_km and 99999999 then
      raise sqlstate 'PT400' using message='Periksa angka odometer awal dan akhir.';
    end if;
    update public.odo_trips set status='VERIFIED',final_start=start_km,final_end=end_km,revision=revision+1
    where source=p_source and id=t.id returning * into t;
  else
    if t.status<>'ACTIVE' then raise sqlstate 'PT409' using message='Hanya perjalanan aktif yang dapat dibatalkan.'; end if;
    update public.odo_trips set status='CANCELLED',revision=revision+1 where source=p_source and id=t.id returning * into t;
  end if;
  insert into public.odo_trip_events(source,trip_id,revision,actor_id,action,reason,odo_start,odo_end)
    values(p_source,t.id,t.revision,p_actor,p_action,reason,t.final_start,t.final_end);
  return public.odo_trip_json(t);
end
$$;

create function public.odo_capture(p_source text,p_actor uuid,p_args jsonb,p_commit boolean)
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
  if member.driver_name is null then raise sqlstate 'PT403' using message='Akun driver Odometer diperlukan.'; end if;
  if taken is null or taken>clock_timestamp()+interval '5 minutes' or phase not in ('start','end') then
    raise sqlstate 'PT400' using message='Periksa jam HP dan tahap foto.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  select * into t from public.odo_trips where source=p_source and id=trip;
  if t.driver_id is not null and t.driver_id<>p_actor then raise sqlstate 'PT404' using message='Perjalanan tidak ditemukan.'; end if;
  if t.status='CANCELLED' then raise sqlstate 'PT409' using message='Perjalanan sudah dibatalkan.'; end if;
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
      or photo.captured_at<>taken or (phase='start' and (t.vehicle_id<>vehicle or t.destination<>dest)) then
      raise sqlstate 'PT409' using message='Tahap ini sudah memiliki foto yang berbeda.';
    end if;
    if photo.stored_at is not null then return jsonb_build_object('complete',true,'trip',public.odo_trip_json(t)); end if;
  elsif p_commit then
    raise sqlstate 'PT409' using message='Ulangi pengiriman foto.';
  else
    if phase='end' and (taken<t.start_at or not exists (select from public.odo_photos p
      where p.source=p_source and p.trip_id=trip and p.stage='start' and p.stored_at is not null)) then
      raise sqlstate 'PT409' using message='Foto awal harus terkirim dan waktu akhir harus sesuai.';
    end if;
    if phase='end' and exists (select from public.odo_photos p where p.source=p_source and p.trip_id=trip and p.stage='start'
      and (hash in (p.digest,p.context_digest) or panel_hash in (p.digest,p.context_digest))) then
      raise sqlstate 'PT400' using message='Ambil foto akhir yang baru.';
    end if;
    if exists (select from public.odo_photos where upload_id=upload) then
      raise sqlstate 'PT409' using message='ID unggahan sudah dipakai.';
    end if;
    insert into public.odo_photos(source,trip_id,stage,upload_id,captured_at,digest,context_digest)
    values(p_source,trip,phase,upload,taken,hash,panel_hash);
  end if;
  if not p_commit then return jsonb_build_object('complete',false); end if;
  update public.odo_photos set stored_at=clock_timestamp() where source=p_source and trip_id=trip and stage=phase;
  update public.odo_trips set revision=revision+1,end_at=case when phase='end' then taken else end_at end,
    status=case when phase='end' then 'REVIEW' else status end where source=p_source and id=trip returning * into t;
  return jsonb_build_object('complete',true,'trip',public.odo_trip_json(t));
exception when unique_violation then
  raise sqlstate 'PT409' using message='Perjalanan atau foto sudah terdaftar. Segarkan dan periksa antrean.';
end
$$;

create function public.odo_proof(p_source text,p_actor uuid,p_trip uuid,p_stage text)
returns uuid language plpgsql stable security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
  proof uuid;
begin
  if not member.admin then raise sqlstate 'PT403' using message='Akses admin Odometer diperlukan.'; end if;
  select upload_id into proof from public.odo_photos where source=p_source and trip_id=p_trip
    and stage=p_stage and stored_at is not null;
  if not found then raise sqlstate 'PT404' using message='Foto tidak ditemukan.'; end if;
  return proof;
end
$$;

create function public.odo_verified(p_source text,p_actor uuid,p_trip uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  t public.odo_trips%rowtype;
begin
  if not exists (select from public.iw29_members where user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akun belum diberi akses BBM.';
  end if;
  select * into t from public.odo_trips where source=p_source and id=p_trip and status='VERIFIED';
  if not found then raise sqlstate 'PT404' using message='Perjalanan belum terverifikasi atau tidak ditemukan.'; end if;
  return jsonb_build_object('id',t.id,'vehicleId',t.vehicle_id,'plate',t.plate,'driver',t.driver_name,
    'odoStart',t.final_start,'odoEnd',t.final_end,'revision',t.revision);
end
$$;

alter table public.bbm_realizations add column odo_trip_id uuid, add column odo_trip_revision integer,
  add foreign key (source,odo_trip_id) references public.odo_trips(source,id),
  add check ((odo_trip_id is null)=(odo_trip_revision is null));

create function public.bbm_post_with_odometer(p_source text,p_actor uuid,p_action text,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  trip uuid := (p_args->>'odoTripId')::uuid;
  proof jsonb;
  receipt jsonb;
begin
  if trip is null or p_action not in ('manual','approve') then
    return public.bbm_post(p_source,p_actor,p_action,p_args);
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  if exists (select from public.bbm_realizations where source=p_source and request_id=(p_args->>'requestId')::uuid) then
    return public.bbm_post(p_source,p_actor,p_action,p_args);
  end if;
  proof := public.odo_verified(p_source,p_actor,trip);
  if proof->'revision' is distinct from p_args->'odoTripRevision' then
    raise sqlstate 'PT409' using message='Bacaan perjalanan sudah dikoreksi. Ambil ulang dari Odometer.';
  end if;
  if proof->>'vehicleId' is distinct from p_args->>'vehicle'
    or upper(trim(proof->>'driver')) is distinct from upper(trim(p_args->>'driver')) then
    raise sqlstate 'PT400' using message='Kendaraan dan driver harus cocok dengan perjalanan Odometer.';
  end if;
  receipt := public.bbm_post(p_source,p_actor,p_action,p_args ||
    jsonb_build_object('odoStart',proof->'odoStart','odoEnd',proof->'odoEnd'));
  update public.bbm_realizations set odo_trip_id=trip,odo_trip_revision=(proof->>'revision')::integer
    where id=(receipt->>'id')::uuid;
  return receipt;
end
$$;

revoke all on function public.odo_actor(text,uuid),public.odo_vehicles(text),
  public.odo_assignment_json(public.odo_assignments),public.odo_trip_json(public.odo_trips),
  public.odo_state(text,uuid),public.odo_action(text,uuid,text,jsonb),public.odo_capture(text,uuid,jsonb,boolean),
  public.odo_proof(text,uuid,uuid,text),public.odo_verified(text,uuid,uuid),public.bbm_post_with_odometer(text,uuid,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.odo_actor(text,uuid),public.odo_vehicles(text),
  public.odo_assignment_json(public.odo_assignments),public.odo_trip_json(public.odo_trips),
  public.odo_state(text,uuid),public.odo_action(text,uuid,text,jsonb),public.odo_capture(text,uuid,jsonb,boolean),
  public.odo_proof(text,uuid,uuid,text),public.odo_verified(text,uuid,uuid),public.bbm_post_with_odometer(text,uuid,text,jsonb)
  to service_role;

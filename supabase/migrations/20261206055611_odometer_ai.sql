create table public.odo_ai_reads (
  source text not null,
  trip_id uuid not null,
  stage text not null,
  claim_id uuid not null,
  requested_by uuid not null references auth.users(id),
  model text not null,
  status text not null check (status in ('RUNNING','READY','FAILED')),
  started_at timestamptz not null,
  lease_until timestamptz not null,
  completed_at timestamptz,
  result jsonb check (jsonb_typeof(result)='object'),
  primary key (source,trip_id,stage),
  foreign key (source,trip_id,stage) references public.odo_photos(source,trip_id,stage),
  check ((status='READY')=(result is not null)),
  check ((status='RUNNING')=(completed_at is null))
);

alter table public.odo_ai_reads enable row level security;
revoke all on public.odo_ai_reads from public,anon,authenticated;
grant select,insert,update on public.odo_ai_reads to service_role;

create function public.odo_ai_claim(p_source text,p_actor uuid,p_trip uuid,p_stage text,p_model text,p_claim uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
  image public.odo_photos%rowtype;
  stamp timestamptz := clock_timestamp();
  claimed uuid;
begin
  if not member.admin then raise sqlstate 'PT403' using message='Akses admin Odometer diperlukan.'; end if;
  if not exists (select from public.odo_trips where source=p_source and id=p_trip and status in ('REVIEW','VERIFIED')) then
    raise sqlstate 'PT409' using message='Pembacaan AI memerlukan perjalanan dengan dua foto lengkap.';
  end if;
  select * into image from public.odo_photos where source=p_source and trip_id=p_trip
    and stage=p_stage and stored_at is not null;
  if not found then raise sqlstate 'PT404' using message='Bukti foto belum tersedia.'; end if;
  insert into public.odo_ai_reads as r (source,trip_id,stage,claim_id,requested_by,model,status,started_at,lease_until)
  values(p_source,p_trip,p_stage,p_claim,p_actor,p_model,'RUNNING',stamp,stamp+interval '90 seconds')
  on conflict (source,trip_id,stage) do update
    set claim_id=excluded.claim_id,requested_by=excluded.requested_by,model=excluded.model,status='RUNNING',
      started_at=excluded.started_at,lease_until=excluded.lease_until,completed_at=null,result=null
    where r.status='FAILED' or (r.status='RUNNING' and r.lease_until<=stamp)
  returning r.claim_id into claimed;
  if not found then
    return jsonb_build_object('claimed',false);
  end if;
  return jsonb_build_object('claimed',true,'uploadId',image.upload_id,'digest',image.digest,
    'contextDigest',image.context_digest);
end
$$;

create function public.odo_ai_finish(p_source text,p_actor uuid,p_trip uuid,p_stage text,p_claim uuid,p_result jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  member public.odo_members%rowtype := public.odo_actor(p_source,p_actor);
begin
  if not member.admin then raise sqlstate 'PT403' using message='Akses admin Odometer diperlukan.'; end if;
  p_result := nullif(p_result,'null'::jsonb);
  update public.odo_ai_reads set status=case when p_result is null then 'FAILED' else 'READY' end,
    result=p_result,completed_at=clock_timestamp()
  where source=p_source and trip_id=p_trip and stage=p_stage and requested_by=p_actor and claim_id=p_claim
    and status='RUNNING' and lease_until>clock_timestamp();
  return found;
end
$$;

create or replace function public.odo_trip_json(t public.odo_trips)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('id',t.id,'driverId',t.driver_id,'driverName',t.driver_name,'vehicleId',t.vehicle_id,
    'plate',t.plate,'destination',t.destination,'status',t.status,'startAt',t.start_at,'endAt',t.end_at,
    'finalStart',t.final_start,'finalEnd',t.final_end,'distance',t.final_end-t.final_start,'revision',t.revision)
  || coalesce((select jsonb_object_agg(p.stage,
      jsonb_build_object('at',p.captured_at,'status','MANUAL','hasContext',p.context_digest is not null)
      || case when a.status is null then '{}'::jsonb else jsonb_build_object('ai',jsonb_build_object(
        'status',case when a.status='RUNNING' and a.lease_until<=now() then 'FAILED' else a.status end,
        'model',a.model,'read',a.result,'completedAt',a.completed_at)) end)
    from public.odo_photos p left join public.odo_ai_reads a using(source,trip_id,stage)
    where p.source=t.source and p.trip_id=t.id and p.stored_at is not null),'{}'::jsonb)
$$;

revoke all on function public.odo_ai_claim(text,uuid,uuid,text,text,uuid),
  public.odo_ai_finish(text,uuid,uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.odo_ai_claim(text,uuid,uuid,text,text,uuid),
  public.odo_ai_finish(text,uuid,uuid,text,uuid,jsonb) to service_role;

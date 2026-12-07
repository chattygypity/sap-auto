create index odo_verified_bbm_search
  on public.odo_trips (source, vehicle_id, upper(trim(driver_name)), end_at desc, id desc)
  where status='VERIFIED';

create function public.bbm_odometer_trips(p_source text,p_actor uuid,p_driver text,p_vehicle text,p_day date)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if not exists (select from public.iw29_members where user_id=p_actor and role in ('operator','reviewer')) then
    raise sqlstate 'PT403' using message='Akun belum diberi akses BBM.';
  end if;
  if p_day is null or length(trim(coalesce(p_driver,''))) not between 1 and 160
    or length(trim(coalesce(p_vehicle,''))) not between 1 and 60 then
    raise sqlstate 'PT400' using message='Pilih tanggal penyaluran, pengemudi, dan kendaraan.';
  end if;
  return (
    with master as (
      select s.catalog from public.bbm_sheet_current c
      join public.bbm_sheet_sync s on s.id=c.sync_id
      where c.source=p_source
    ), matched as materialized (
      select t.id,t.vehicle_id,t.plate,t.driver_name,t.destination,t.start_at,t.end_at,t.final_start,t.final_end,t.revision
      from public.odo_trips t
      where t.source=p_source and t.status='VERIFIED' and t.vehicle_id=p_vehicle
        and upper(trim(t.driver_name))=upper(trim(p_driver))
        and t.start_at<((p_day+1)::timestamp at time zone 'Asia/Makassar')
        and t.end_at>=(p_day::timestamp at time zone 'Asia/Makassar')
        and exists (
          select from master m cross join lateral jsonb_array_elements(m.catalog->'drivers') d
          where upper(trim(d->>'name'))=upper(trim(p_driver))
        )
        and exists (
          select from master m cross join lateral jsonb_array_elements(m.catalog->'vehicles') v
          where v->>'key'=p_vehicle
        )
      order by t.end_at desc,t.id desc
      limit 31
    ), page as (
      select * from matched order by end_at desc,id desc limit 30
    )
    select jsonb_build_object(
      'trips',coalesce(jsonb_agg(jsonb_build_object('id',id,'vehicleId',vehicle_id,'plate',plate,
        'driver',driver_name,'destination',destination,'startAt',start_at,'endAt',end_at,
        'odoStart',final_start,'odoEnd',final_end,'revision',revision) order by end_at desc,id desc),'[]'::jsonb),
      'more',(select count(*)>30 from matched)
    )
    from page
  );
end
$$;

create function public.bbm_pilot_report(p_source text,p_month date,p_dept text,p_fuel text,
  p_category text,p_offset integer,p_limit integer)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with report as materialized (
    select public.bbm_report(p_source,'pilot',p_month,p_dept,p_fuel,p_category,p_offset,p_limit) as payload
  )
  select report.payload || jsonb_build_object('rows',coalesce((
    select jsonb_agg(entry.item || jsonb_build_object('odo_start',r.odo_start,'odo_end',r.odo_end,
      'odo_trip_id',r.odo_trip_id,'odo_trip_revision',r.odo_trip_revision) order by entry.position)
    from jsonb_array_elements(report.payload->'rows') with ordinality entry(item,position)
    join public.bbm_realizations r on r.source=p_source and r.id=(entry.item->>'id')::uuid
  ), '[]'::jsonb))
  from report;
$$;

revoke all on function public.bbm_odometer_trips(text,uuid,text,text,date),
  public.bbm_pilot_report(text,date,text,text,text,integer,integer) from public,anon,authenticated;
grant execute on function public.bbm_odometer_trips(text,uuid,text,text,date),
  public.bbm_pilot_report(text,date,text,text,text,integer,integer) to service_role;

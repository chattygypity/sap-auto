create table public.admin_data_members (
  source text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  primary key (source,user_id)
);

alter table public.admin_data_members enable row level security;
revoke all on public.admin_data_members from public,anon,authenticated,service_role;
grant select on public.admin_data_members to service_role;

create function public.admin_data_preview(
  p_source text,p_actor uuid,p_kind text,p_from date,p_to date,p_offset integer,p_id uuid
)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  target jsonb;
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan.';
  end if;
  if p_kind is null or p_kind not in ('imports','trips') or p_from>p_to
      or p_offset is null or p_offset<0 then
    raise sqlstate 'PT400' using message='Filter inventaris tidak valid.';
  end if;

  with items as (
    select i.id,i.file_name as label,i.selected_on as day,i.imported_at as sort_at,
      null::text as status,null::text as plate,null::text as notif
    from public.iw29_imports i
    where p_kind='imports' and i.source=p_source and (p_id is null or i.id=p_id)
    union all
    select t.id,t.driver_name,(coalesce(t.start_at,t.assigned_at) at time zone 'Asia/Makassar')::date,
      coalesce(t.start_at,t.assigned_at),t.status,t.plate,t.bbm_notif
    from public.odo_trips t
    where p_kind='trips' and t.source=p_source and (p_id is null or t.id=p_id)
  ), page as (
    select * from items
    where (p_from is null or day>=p_from) and (p_to is null or day<=p_to)
    order by day desc nulls last,sort_at desc nulls last,id
    limit 26 offset p_offset
  )
  select jsonb_build_object(
    'rows',coalesce((select jsonb_agg(to_jsonb(r)-'sort_at' order by r.day desc nulls last,
      r.sort_at desc nulls last,r.id) from (
        select * from page order by day desc nulls last,sort_at desc nulls last,id limit 25
      ) r),'[]'::jsonb),
    'more',(select count(*)>25 from page)
  ) into target;

  if p_id is null then return target; end if;
  target := target->'rows'->0;
  if target is null then
    raise sqlstate 'PT404' using message='Data tidak ditemukan pada dataset ini.';
  end if;

  return (
    with snapshots as materialized (
      select s.snapshot_key,s.notif,s.valid_notif,s.data->>'order' as sap_order
      from public.iw29_snapshots s
      where p_kind='imports' and s.source=p_source and s.import_id=p_id
    ), requests as materialized (
      select q.notif from public.bbm_requests q
      where q.source=p_source and (
        q.snapshot_key in (select snapshot_key from snapshots)
        or (p_kind='trips' and q.notif=target->>'notif'))
    ), trips as materialized (
      select t.id,t.status from public.odo_trips t where t.source=p_source and (
        (p_kind='trips' and t.id=p_id)
        or (p_kind='imports' and (
          t.bbm_notif in (select notif from requests)
          or t.id in (select r.odo_trip_id from public.bbm_realizations r
            where r.source=p_source and r.version_snapshot in (select snapshot_key from snapshots)))))
    ), photos as materialized (
      select p.stored_at,p.context_digest from public.odo_photos p
      where p.source=p_source and p.trip_id in (select id from trips)
    ), notifications as (
      select distinct notif from snapshots where valid_notif
      union select notif from requests
    ), realizations as materialized (
      select r.id,r.day,r.notif,r.sap_order,r.status from public.bbm_realizations r
      where r.source=p_source and (
        r.version_snapshot in (select snapshot_key from snapshots)
        or r.odo_trip_id in (select id from trips)
        or r.notif in (select notif from notifications))
    ), recent_realizations as (
      select * from realizations order by day desc,id limit 10
    )
    select jsonb_build_object(
      'target',target,
      'counts',jsonb_build_object(
        'versions',(select count(*) from snapshots),
        'notifications',(select count(*) from notifications),
        'currentCandidates',(select count(*) from public.iw29_candidates c
          where p_kind='imports' and c.source=p_source and c.import_id=p_id),
        'exportJobs',(select count(*) from public.iw29_export_jobs j
          where p_kind='imports' and j.source=p_source and (j.receipt_id=p_id or j.upload_id in
            (select u.id from public.iw29_uploads u where u.source=p_source and u.import_id=p_id))),
        'requests',(select count(*) from requests),
        'trips',(select count(*) from trips),
        'openTrips',(select count(*) from trips where status in ('WAITING','ACTIVE','REVIEW')),
        'photos',(select coalesce(sum(1+(context_digest is not null)::integer),0)
          from photos where stored_at is not null),
        'pendingPhotos',(select count(*) from photos where stored_at is null),
        'tripEvents',(select count(*) from public.odo_trip_events e
          where e.source=p_source and e.trip_id in (select id from trips)),
        'realizations',(select count(*) from realizations),
        'sheetRows',(select count(*) from public.bbm_sheet_current c
          join public.bbm_sheet_rows r on r.sync_id=c.sync_id
          where c.source=p_source and (r.notif in (select notif from notifications)
            or (r.sap_order<>'' and r.sap_order in (select sap_order from snapshots))))
      ),
      'realizations',coalesce((select jsonb_agg(to_jsonb(r)-'id' order by r.day desc,r.id)
        from recent_realizations r),'[]'::jsonb)
    )
  );
end;
$$;

revoke all on function public.admin_data_preview(text,uuid,text,date,date,integer,uuid) from public,anon,authenticated;
grant execute on function public.admin_data_preview(text,uuid,text,date,date,integer,uuid) to service_role;

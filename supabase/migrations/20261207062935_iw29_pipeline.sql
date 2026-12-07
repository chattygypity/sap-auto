create function public.iw29_pipeline(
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
        q.request_type,t.status as trip_status,coalesce(t.driver_name,r.driver) as driver,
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
          when 'BBM' then c.indication or q.notif is not null or r.id is not null or sheet.plate is not null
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

revoke all on function public.iw29_pipeline(text,uuid,text,text,text,integer,integer) from public,anon,authenticated;
grant execute on function public.iw29_pipeline(text,uuid,text,text,text,integer,integer) to service_role;

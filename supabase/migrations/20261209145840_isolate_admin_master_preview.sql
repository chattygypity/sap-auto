-- Master pilot disiapkan terpisah dari lookup operasional pada database bersama.
alter table public.admin_master_sources add column catalog_enabled boolean not null default false;

create or replace function public.master_cost_centers(p_source text)
returns setof public.iw29_cost_centers language sql stable security invoker set search_path='' as $$
  select m.cost_center,m.unit,m.dept from public.iw29_cost_centers m
    where not exists (select 1 from public.admin_master_sources where source=p_source and catalog_enabled)
  union all
  select public.iw29_cost_center_code(c.code),u.name,
    case when d.name='Belum dipetakan' then null else d.name end
    from public.admin_master_records c
    join public.admin_master_sources ms on ms.source=c.source and ms.catalog_enabled
    join public.admin_master_records u on u.source=c.source and u.id=c.parent_id and u.active
    join public.admin_master_records d on d.source=u.source and d.id=u.parent_id and d.active
    where c.source=p_source and c.kind='costCenters' and c.active
$$;

create or replace view public.bbm_master_sheet_sync with (security_invoker=true) as
  select s.id,s.source,s.workbook_hash,s.captured_at,s.expected_rows,
    case when ms.source is null then s.catalog else s.catalog||jsonb_build_object(
      'vehicles',coalesce((select jsonb_agg(jsonb_build_object('key',r.code,'plate',r.name,'type',r.detail) order by r.name)
        from public.admin_master_records r where r.source=s.source and r.kind='vehicles' and r.active),'[]'::jsonb),
      'drivers',coalesce((select jsonb_agg(jsonb_build_object('name',r.name) order by r.name)
        from public.admin_master_records r where r.source=s.source and r.kind='drivers' and r.active),'[]'::jsonb),
      'units',coalesce((select jsonb_agg(jsonb_build_object('unit',r.name,'dept',d.name) order by r.name)
        from public.admin_master_records r join public.admin_master_records d
          on d.source=r.source and d.id=r.parent_id and d.active
        where r.source=s.source and r.kind='units' and r.domain='BBM' and r.active),'[]'::jsonb)
    ) end as catalog,s.report_month,s.published_at
  from public.bbm_sheet_sync s left join public.admin_master_sources ms on ms.source=s.source and ms.catalog_enabled;

create or replace function public.admin_master_list(p_source text,p_actor uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
begin
  perform public.admin_master_authorize(p_source,p_actor);
  return jsonb_build_object(
    'initialized',exists(select 1 from public.admin_master_sources where source=p_source),
    'operational',exists(select 1 from public.admin_master_sources where source=p_source and catalog_enabled),
    'rows',coalesce((
      select jsonb_agg((to_jsonb(r)-'source')||jsonb_build_object('parent_code',p.code,'parent_name',p.name)
        order by r.domain,r.name,r.code)
      from public.admin_master_records r left join public.admin_master_records p on p.source=r.source and p.id=r.parent_id
      where r.source=p_source
    ),'[]'::jsonb),
    'history',coalesce((
      select jsonb_agg(to_jsonb(h) order by h.applied_at desc)
      from (select id,actor,applied_at,result->'counts' as counts from public.admin_master_batches
        where source=p_source order by applied_at desc limit 15) h
    ),'[]'::jsonb)
  );
end
$$;

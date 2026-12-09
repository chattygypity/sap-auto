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
), departments_ytd as (
  select dept name,count(*) count,sum(liters) liters,sum(cost) cost
  from scope cross join bounds b where day>=b.year_start and day<b.next_month group by dept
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
  'departmentsYtd',coalesce((select jsonb_agg(to_jsonb(d) order by d.name) from departments_ytd d),'[]'::jsonb),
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

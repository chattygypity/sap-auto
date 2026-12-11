create table public.rkap_period_closes (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  lane text not null check (lane in ('sheets','pilot')),
  month date not null check (extract(day from month)=1),
  revision integer not null check (revision>0),
  version_id uuid not null references public.rkap_versions(id),
  sheet_sync_id uuid references public.bbm_sheet_sync(id),
  captured_at timestamptz,
  facts jsonb not null,
  reconciliation jsonb not null,
  included_pending boolean not null,
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  closed_by uuid not null,
  closed_at timestamptz not null default now(),
  unique(source,lane,month,revision),
  check ((lane='sheets')=(sheet_sync_id is not null))
);

alter table public.rkap_period_closes enable row level security;
revoke all on public.rkap_period_closes from public,anon,authenticated,service_role;
grant select,insert on public.rkap_period_closes to service_role;

-- Match the existing monthly BBM report on each lane, including provisional pilot realizations.
create function public.rkap_actual_facts(p_source text,p_lane text,p_sync uuid,p_start date,p_end date)
returns table (id text,tie integer,day date,notif text,sap_order text,unit text,dept text,category text,
  fuel text,liters numeric,cost numeric,plate text,status text,unit_code text,mapping text)
language sql stable set search_path='' as $$
  with actual as (
    select h.legacy_id id,h.sheet_row tie,h.day,h.notif,h.sap_order,h.unit,h.dept,h.category,h.fuel,h.liters,
      h.cost,h.plate,null::text status
    from public.bbm_sheet_rows h where p_lane='sheets' and h.sync_id=p_sync and h.day>=p_start and h.day<p_end
    union all
    select n.id::text,0,n.day,n.notif,coalesce(n.sap_order,''),n.unit,n.dept,n.category,n.fuel,n.liters,
      n.cost,n.plate,n.status
    from public.bbm_realizations n where p_lane='pilot' and n.source=p_source and n.day>=p_start and n.day<p_end
  )
  select a.id,a.tie,a.day,a.notif,a.sap_order,a.unit,a.dept,a.category,
    coalesce(nullif(upper(btrim(a.fuel)),''),'TANPA JENIS'),a.liters,a.cost,a.plate,a.status,m.code,
    case m.matches when 0 then 'unmapped' when 1 then 'mapped' else 'ambiguous' end
  from actual a
  cross join lateral (
    select case when count(distinct hit.unit_code)=1 then min(hit.unit_code) end code,
      count(distinct hit.unit_code) matches
    from (
      select x.unit_code,dense_rank() over (order by (x.actual_unit<>'') desc) priority
      from public.rkap_unit_aliases x
      where x.source=p_source and lower(btrim(x.actual_department))=lower(btrim(a.dept))
        and (x.actual_unit='' or lower(btrim(x.actual_unit))=lower(btrim(a.unit)))
        and x.valid_from<=a.day and (x.valid_until is null or a.day<x.valid_until)
    ) hit where hit.priority=1
  ) m
$$;

create index rkap_alias_department on public.rkap_unit_aliases(source,lower(btrim(actual_department)));

create function public.rkap_close_month(p_source text,p_actor uuid,p_lane text,p_month date,
  p_token text,p_reason text,p_include_pending boolean)
returns jsonb language plpgsql set search_path='' as $$
declare
  local_today date := (statement_timestamp() at time zone 'Asia/Makassar')::date;
  next_month date := (p_month+interval '1 month')::date;
  v public.rkap_versions%rowtype;
  prior public.rkap_period_closes%rowtype;
  s public.bbm_sheet_sync%rowtype;
  entry public.rkap_period_closes%rowtype;
  data jsonb;
  totals jsonb;
  manifest text;
begin
  if not exists(select from public.rkap_members where source=p_source and user_id=p_actor and role='approver') then
    raise sqlstate 'PT403' using message='Akses penyetuju RKAP diperlukan.';
  end if;
  if p_lane is null or p_lane not in ('sheets','pilot') or p_month is null or extract(day from p_month)<>1
    or p_month<date '2000-01-01' or p_month>=date '2100-01-01' then
    raise sqlstate 'PT400' using message='Periode atau sumber tutup bulan tidak valid.';
  end if;
  if next_month>local_today then
    raise sqlstate 'PT409' using message='Tutup bulan tersedia setelah bulan berakhir di WITA.';
  end if;
  if p_token is not null then
    if length(btrim(coalesce(p_reason,''))) not between 1 and 1000 then
      raise sqlstate 'PT400' using message='Isi alasan keputusan tutup bulan.';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('rkap-close:'||p_source||':'||p_lane||':'||p_month,0));
    -- Coordinate with publication so the baseline cannot change during a close.
    perform pg_advisory_xact_lock(hashtextextended('rkap:'||p_source||':'||extract(year from p_month)::integer,0));
  end if;
  select * into v from public.rkap_versions
  where source=p_source and year=extract(year from p_month) and state='published';
  if not found then raise sqlstate 'PT409' using message='Terbitkan RKAP untuk tahun ini sebelum tutup bulan.'; end if;
  select * into prior from public.rkap_period_closes
  where source=p_source and lane=p_lane and month=p_month order by revision desc limit 1;
  if p_lane='sheets' then
    select snap.* into s from public.bbm_sheet_current c join public.bbm_sheet_sync snap on snap.id=c.sync_id
    where c.source=p_source and snap.source=p_source;
    if not found or (s.captured_at at time zone 'Asia/Makassar')::date < next_month then
      raise sqlstate 'PT409' using message='Salinan Google Sheets yang dibuat setelah akhir bulan belum tersedia.';
    end if;
  end if;

  select coalesce(jsonb_agg(to_jsonb(f) order by day,tie,id),'[]'),
    jsonb_build_object('count',count(*),'liters',coalesce(sum(liters),0),'cost',coalesce(sum(cost),0),
      'pending',count(*) filter(where status='SAP_MENYUSUL'),
      'unmapped',count(*) filter(where unit_code is null),
      'first_day',min(day),'last_day',max(day)) into data,totals
  from public.rkap_actual_facts(p_source,p_lane,s.id,p_month,next_month) f;
  manifest := encode(sha256(convert_to(jsonb_build_array(v.id,prior.id,s.id,data)::text,'UTF8')),'hex');
  if p_token is null then
    return jsonb_build_object('token',manifest,'live',totals,'earlier',prior.reconciliation,
      'revision',coalesce(prior.revision,0)+1,'version',v.version,'captured_at',s.captured_at,
      'cutoff',next_month-1);
  end if;
  if p_token<>manifest then
    raise sqlstate 'PT409' using message='Data, pemetaan, atau pagu berubah. Periksa ulang pratinjau tutup bulan.';
  end if;
  if (totals->>'pending')::integer>0 and p_include_pending is not true then
    raise sqlstate 'PT409' using message='Konfirmasikan penyertaan SAP Menyusul atau lengkapi transaksi sebelum tutup bulan.';
  end if;
  insert into public.rkap_period_closes(source,lane,month,revision,version_id,sheet_sync_id,captured_at,facts,
    reconciliation,included_pending,reason,closed_by)
  values(p_source,p_lane,p_month,coalesce(prior.revision,0)+1,v.id,s.id,coalesce(s.captured_at,statement_timestamp()),
    data,totals,(totals->>'pending')::integer>0,btrim(p_reason),p_actor) returning * into entry;
  return to_jsonb(entry)-'facts';
end
$$;

create function public.rkap_kpi_report(p_source text,p_actor uuid,p_lane text,p_month date,p_unit text,p_fuel text,
  p_version uuid,p_close uuid,p_exception text,p_offset integer,p_limit integer)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  plan_version uuid := p_version;
  period_start date := make_date(extract(year from p_month)::integer,1,1);
  period_end date := (period_start+interval '1 year')::date;
  local_today date := (statement_timestamp() at time zone 'Asia/Makassar')::date;
begin
  if not exists(select from public.rkap_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.';
  end if;
  if p_lane is null or p_lane not in ('sheets','pilot') or p_month is null or extract(day from p_month)<>1
    or p_month<date '2000-01-01' or p_month>=date '2100-01-01'
    or p_exception is null or p_exception not in ('','unmapped','no_budget','zero_budget') then
    raise sqlstate 'PT400' using message='Periode, sumber, atau filter laporan tidak valid.';
  end if;
  if p_version is not null and not exists (
    select from public.rkap_versions where source=p_source and year=extract(year from p_month)
      and id=p_version and state in ('published','archived')
  ) then raise sqlstate 'PT404' using message='Versi RKAP terbit tidak ditemukan untuk tahun ini.'; end if;
  if p_close is not null and not exists (
    select from public.rkap_period_closes where source=p_source and lane=p_lane and month=p_month and id=p_close
  ) then raise sqlstate 'PT404' using message='Revisi tutup bulan tidak ditemukan.'; end if;
  if plan_version is null then
    select id into plan_version from public.rkap_versions
    where source=p_source and year=extract(year from p_month) and state='published';
  end if;

  return (with snapshot as materialized (
    select s.id,s.captured_at from public.bbm_sheet_current c
    join public.bbm_sheet_sync s on s.id=c.sync_id and s.source=c.source where c.source=p_source and p_lane='sheets'
  ), closes as materialized (
    select distinct on (month) * from public.rkap_period_closes c
    where c.source=p_source and c.lane=p_lane and c.month>=period_start and c.month<period_end
      and (p_close is null or c.month<>p_month or c.id=p_close)
    order by month,revision desc
  ), periods as materialized (
    select g::date as month,c.id close_id,c.revision,c.closed_at,c.captured_at closed_capture,
      coalesce(p_version,c.version_id,plan_version) version_id,c.version_id close_version,
      case when c.id is not null then (g+interval '1 month')::date-1
        when p_lane='pilot' then least((g+interval '1 month')::date-1,local_today)
        else least((g+interval '1 month')::date-1,local_today,(s.captured_at at time zone 'Asia/Makassar')::date)
      end cutoff,
      case when c.id is not null then 'closed' when g::date>local_today then 'future'
        when p_lane='sheets' and s.id is null then 'unavailable' else 'open' end state
    from generate_series(period_start::timestamp,(period_end-interval '1 month')::timestamp,interval '1 month') g
    left join closes c on c.month=g::date left join snapshot s on true
  ), last_full as (
    select coalesce(min(month) filter(where close_id is null),(p_month+interval '1 month')::date) end_exclusive
    from periods where month<=p_month
  ), facts as materialized (
    select p.month,f.*
    from public.rkap_actual_facts(p_source,p_lane,(select id from snapshot),
      period_start,least(period_end,local_today+1,coalesce((select (captured_at at time zone 'Asia/Makassar')::date+1 from snapshot),period_end))) f
    join periods p on p.month=date_trunc('month',f.day)::date and p.close_id is null
    union all
    select c.month,f.*
    from closes c cross join lateral jsonb_to_recordset(c.facts)
      f(id text,tie integer,day date,notif text,sap_order text,unit text,dept text,category text,
        fuel text,liters numeric,cost numeric,plate text,status text,unit_code text,mapping text)
  ), plan as materialized (
    select p.month,l.unit_code,l.fuel,l.liters,l.rate,l.rupiah,l.rupiah*(1+v.admin_pct) gross,u->>'label' label
    from periods p join public.rkap_versions v on v.id=p.version_id
    join public.rkap_plan_lines l on l.version_id=v.id and l.month=extract(month from p.month)
    join lateral jsonb_array_elements(v.catalog) u on u->>'code'=l.unit_code
  ), scoped_facts as materialized (
    select f.*, b.liters plan_liters,b.rupiah plan_cost,
      case when f.unit_code is null then 'unmapped'
        when b.unit_code is null then 'no_budget'
        when (b.liters=0 and f.liters>0) or (b.rupiah=0 and f.cost>0) then 'zero_budget' end exception
    from facts f left join plan b on (b.month,b.unit_code,b.fuel)=(f.month,f.unit_code,f.fuel)
    where (p_unit='' or p_unit=coalesce(f.unit_code,'__unmapped__')) and (p_fuel='' or p_fuel=f.fuel)
  ), actual_groups as (
    select month,coalesce(unit_code,'__unmapped__') code,fuel,count(*) n,sum(liters) liters,sum(cost) cost,
      coalesce(sum(liters) filter(where unit_code is not null),0) mapped_liters,
      coalesce(sum(cost) filter(where unit_code is not null),0) mapped_cost,
      count(*) filter(where exception='unmapped') unmapped,
      count(*) filter(where exception='no_budget') unbudgeted,
      count(*) filter(where exception='zero_budget') zero_budget,
      coalesce(sum(liters) filter(where exception is not null),0) exception_liters,
      coalesce(sum(cost) filter(where exception is not null),0) exception_cost
    from scoped_facts group by 1,2,3
  ), picked_plan as (
    select * from plan where (p_unit='' or p_unit=unit_code) and (p_fuel='' or p_fuel=fuel)
  ), groups as materialized (
    select coalesce(b.month,a.month) as month,coalesce(b.unit_code,a.code) code,coalesce(b.fuel,a.fuel) fuel,
      b.label,b.liters plan_liters,b.rupiah plan_cost,b.gross plan_gross,a.liters,a.cost,a.n,
      a.mapped_liters,a.mapped_cost,a.unmapped,a.unbudgeted,a.zero_budget,a.exception_liters,a.exception_cost,
      case when b.liters>0 then (coalesce(a.liters,0)-b.liters)*b.rate end volume_delta,
      case when b.liters>0 then coalesce(a.cost,0)-coalesce(a.liters,0)*b.rate end rate_delta
    from picked_plan b full join actual_groups a on (b.month,b.unit_code,b.fuel)=(a.month,a.code,a.fuel)
  ), aggregations as (
    select grouping(month,code) level,month,code,max(label) label,
      sum(plan_liters) plan_liters,sum(plan_cost) plan_cost,sum(plan_gross) plan_gross,sum(liters) liters,
      sum(cost) cost,coalesce(sum(n),0) count,coalesce(sum(mapped_liters),0) mapped_liters,
      coalesce(sum(mapped_cost),0) mapped_cost,coalesce(sum(unmapped),0) unmapped,
      coalesce(sum(unbudgeted),0) unbudgeted,coalesce(sum(zero_budget),0) zero_budget,
      coalesce(sum(exception_liters),0) exception_liters,coalesce(sum(exception_cost),0) exception_cost,
      sum(volume_delta) volume_delta,sum(rate_delta) rate_delta
    from groups
    group by grouping sets ((month),(month,code))
  ), monthly as materialized (
    select p.month,p.state,p.close_id,p.close_version,p.version_id,p.revision,p.closed_at,p.closed_capture,
      case when p.state in ('future','unavailable') then null else p.cutoff end cutoff,v.version,
      a.plan_liters,a.plan_cost,a.plan_gross,
      case when p.state='closed' then coalesce(a.liters,0) else a.liters end liters,
      case when p.state='closed' then coalesce(a.cost,0) else a.cost end cost,coalesce(a.count,0) count,
      coalesce(a.mapped_liters,0) mapped_liters,coalesce(a.mapped_cost,0) mapped_cost,
      coalesce(a.unmapped,0) unmapped,coalesce(a.unbudgeted,0) unbudgeted,coalesce(a.zero_budget,0) zero_budget,
      coalesce(a.exception_liters,0) exception_liters,coalesce(a.exception_cost,0) exception_cost
    from periods p left join aggregations a on a.month=p.month and a.level=1
    left join public.rkap_versions v on v.id=p.version_id
  ), departments as (
    select a.code,coalesce(a.label,(select u.label from public.rkap_units u
      where u.source=p_source and u.code=a.code),'Belum dipetakan') label,a.plan_liters,a.plan_cost,a.plan_gross,
      case when m.state='closed' then coalesce(a.liters,0) else a.liters end liters,
      case when m.state='closed' then coalesce(a.cost,0) else a.cost end cost,a.count,a.unmapped,a.unbudgeted,a.zero_budget,
      a.exception_liters,a.exception_cost,
      case when m.state='closed' or a.count>0 then a.volume_delta end volume_delta,
      case when m.state='closed' or a.count>0 then a.rate_delta end rate_delta
    from aggregations a join monthly m using(month) where a.level=0 and a.month=p_month
  ), details as materialized (
    select * from scoped_facts
    where month=p_month and (p_exception='' or exception=p_exception)
  ), detail_page as (
    select * from details order by day desc,tie desc,id
    limit least(greatest(p_limit,0),5001) offset greatest(p_offset,0)
  ), year_data as (
    select sum(plan_liters) annual_liters,sum(plan_cost) annual_cost,sum(plan_gross) annual_gross,
      count(*) filter(where month<end_exclusive) months_closed,
      sum(plan_liters) filter(where month<end_exclusive) plan_liters,
      sum(plan_cost) filter(where month<end_exclusive) plan_cost,
      sum(plan_gross) filter(where month<end_exclusive) plan_gross,
      sum(liters) filter(where month<end_exclusive) liters,sum(cost) filter(where month<end_exclusive) cost,
      sum(count) filter(where month<end_exclusive) count,
      max(month) filter(where month<end_exclusive) through
    from monthly cross join last_full
  )
  select jsonb_build_object(
    'month',p_month,'lane',p_lane,'snapshot',(select to_jsonb(s) from snapshot s),
    'summary',(select to_jsonb(m) from monthly m where m.month=p_month),
    'trend',(select jsonb_agg(to_jsonb(m) order by month) from monthly m),
    'departments',coalesce((select jsonb_agg(to_jsonb(d) order by d.label,d.code) from departments d),'[]'),
    'ytd',(select to_jsonb(y) from year_data y),
    'rows',coalesce((select jsonb_agg(to_jsonb(f)-'tie'-'month' order by day desc,tie desc,id) from detail_page f),'[]'),
    'detail_count',(select count(*) from details),
    'detail_digest',(select encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(f) order by day desc,tie desc,id),'[]')::text,
      'UTF8')),'hex') from details f),
    'available_units',coalesce((select jsonb_agg(to_jsonb(u) order by u.label,u.code) from (
      select distinct on (code) code,label from (
        select unit_code code,label,0 priority from plan
        union all select u.code,u.label,1 from public.rkap_units u where u.source=p_source
        union all select unit_code,unit_code,2 from facts where unit_code is not null
      ) candidates order by code,priority,label
    ) u),'[]'),
    'available_fuels',coalesce((select jsonb_agg(fuel order by fuel) from (
      select fuel from plan union select fuel from facts union select 'PERTAMAX' union select 'DEXLITE'
    ) fuels),'[]'),
    'versions',coalesce((select jsonb_agg(jsonb_build_object('id',id,'version',version,'state',state) order by version desc)
      from public.rkap_versions where source=p_source and year=extract(year from p_month)
        and state in ('published','archived')),'[]'),
    'closes',coalesce((select jsonb_agg(to_jsonb(c)-'facts' order by revision desc) from public.rkap_period_closes c
      where source=p_source and lane=p_lane and month=p_month),'[]'),
    'range',(select jsonb_build_object('first_day',min(day),'last_day',max(day)) from facts)
  ));
end
$$;

revoke all on function public.rkap_actual_facts(text,text,uuid,date,date),
  public.rkap_close_month(text,uuid,text,date,text,text,boolean),
  public.rkap_kpi_report(text,uuid,text,date,text,text,uuid,uuid,text,integer,integer)
  from public,anon,authenticated;
grant execute on function public.rkap_actual_facts(text,text,uuid,date,date),
  public.rkap_close_month(text,uuid,text,date,text,text,boolean),
  public.rkap_kpi_report(text,uuid,text,date,text,text,uuid,uuid,text,integer,integer) to service_role;

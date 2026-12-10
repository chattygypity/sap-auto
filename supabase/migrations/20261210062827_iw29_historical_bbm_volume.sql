alter table public.bbm_realizations
  alter column rate drop not null,
  alter column rate_since drop not null,
  add constraint bbm_realizations_rate_pair check (
    (rate is not null and rate_since is not null)
    or (sap_automatic and rate is null and rate_since is null)
  );

-- The newest effective date is authoritative. A gap or conflicting values
-- at that date leaves the cost unknown, while keeping the reported volume.
create function public.bbm_effective_sap_rate(p_rates jsonb,p_fuel text,p_day date)
returns table(rate numeric,rate_since date,fuel text)
language sql stable security invoker set search_path='' as $$
  select case when latest.low_rate=latest.high_rate
    and latest.low_rate between 0.000001 and 1000000000 then latest.low_rate end,
    case when latest.low_rate=latest.high_rate
    and latest.low_rate between 0.000001 and 1000000000 then latest.effective end,
    coalesce(latest.fuel,p_fuel)
  from (select 1) seed
  left join lateral (
    select (v.item->>'day')::date effective,min((v.item->>'rate')::numeric) low_rate,
      max((v.item->>'rate')::numeric) high_rate,min(v.item->>'fuel') fuel
    from jsonb_array_elements(p_rates) v(item)
    where lower(v.item->>'fuel')=lower(p_fuel) and (v.item->>'day')::date<=p_day
    group by 1 order by 1 desc limit 1
  ) latest on true;
$$;
revoke all on function public.bbm_effective_sap_rate(jsonb,text,date) from public,anon,authenticated;
grant execute on function public.bbm_effective_sap_rate(jsonb,text,date) to service_role;

-- Keep the active source-specific catalog and Cost Center lookups, which
-- can come from the Admin Master deployment or the original Sheets catalog.
do $migration$
declare
  definition text := replace(pg_get_functiondef('public.bbm_record_iw29(text,uuid,uuid,jsonb)'::regprocedure),chr(13),'');
  lookup_start integer := strpos(definition,'    select (v.item->>');
  lookup_end integer := strpos(definition,'    issue:=case');
  tariff_gate text := replace($gate$      when active_rate is null or active_rate<>high_rate or active_rate not between 0.000001 and 1000000000
        then 'Tarif BBM belum tersedia atau bertentangan pada tanggal notifikasi.'
$gate$,chr(13),'');
begin
  if lookup_start=0 or lookup_end<=lookup_start or strpos(definition,tariff_gate)=0 then
    raise exception 'Definisi pencatatan SAP tidak sesuai dengan migrasi tarif historis.';
  end if;
  definition := overlay(definition placing
    $lookup$    select t.rate,t.rate_since,t.fuel into active_rate,effective,fuel_key
      from public.bbm_effective_sap_rate(catalog.catalog->'rates',fuel_key,day_at) t;

$lookup$ from lookup_start for lookup_end-lookup_start);
  definition := replace(definition,tariff_gate,'');
  definition := replace(definition,'  high_rate numeric;'||chr(10),'');
  definition := replace(definition,$old$day_at not between date '2000-01-01' and (clock_timestamp() at time zone 'Asia/Makassar')::date$old$,
    $new$day_at > (clock_timestamp() at time zone 'Asia/Makassar')::date or not isfinite(day_at)$new$);
  execute definition;
end
$migration$;

-- Publishing a new verified Sheets catalog fills previously unknown
-- costs using the original transaction dates and existing realization IDs.
create index bbm_native_pending_rate on public.bbm_realizations(source) where rate is null;

create function public.bbm_refresh_pending_sap_rates()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='UPDATE' and old.sync_id=new.sync_id then return new; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:' || new.source,0));

  with catalog as (
    select s.catalog->'rates' rates from public.bbm_sheet_sync s where s.id=new.sync_id
  ), pending as (
    select r.id,t.rate,t.rate_since
    from public.bbm_realizations r cross join catalog c
    cross join lateral public.bbm_effective_sap_rate(c.rates,r.fuel,r.day) t
    where r.source=new.source and r.rate is null and t.rate is not null
  )
  update public.bbm_realizations r
    set rate=p.rate,rate_since=p.rate_since,updated_at=clock_timestamp(),revision=r.revision+1
    from pending p where r.id=p.id and r.rate is null;
  return new;
end;
$$;
revoke all on function public.bbm_refresh_pending_sap_rates() from public,anon,authenticated;
grant execute on function public.bbm_refresh_pending_sap_rates() to service_role;
create trigger bbm_refresh_pending_sap_rates
  after insert or update of sync_id on public.bbm_sheet_current
  for each row execute function public.bbm_refresh_pending_sap_rates();

do $migration$
declare
  definition text := pg_get_functiondef('public.bbm_report(text,text,date,text,text,text,integer,integer)'::regprocedure);
  summary_expr text := 'coalesce(sum(liters),0) liters,coalesce(sum(cost),0) cost';
begin
  if strpos(definition,summary_expr)=0 then
    raise exception 'Definisi ringkasan BBM tidak sesuai dengan migrasi tarif historis.';
  end if;
  definition := replace(definition,summary_expr,
    summary_expr||',nullif(count(*) filter(where cost is null),0) unpriced');
  definition := replace(definition,'select to_jsonb(t) from totals t','select jsonb_strip_nulls(to_jsonb(t)) from totals t');
  definition := replace(definition,
    'sum(s.cost) filter(where s.day>=b.last_month and s.day<b.month_start) last_cost',
    'case when count(*) filter(where s.day>=b.last_month and s.day<b.month_start and s.cost is null)=0'
    ||' then sum(s.cost) filter(where s.day>=b.last_month and s.day<b.month_start) end last_cost');
  definition := replace(definition,
    $old$sum(s.cost) filter(where s.day>=b.last_year and s.day<(b.last_year+interval '1 month')::date) year_cost$old$,
    $new$case when count(*) filter(where s.day>=b.last_year and s.day<(b.last_year+interval '1 month')::date and s.cost is null)=0
      then sum(s.cost) filter(where s.day>=b.last_year and s.day<(b.last_year+interval '1 month')::date) end year_cost$new$);
  execute definition;
end
$migration$;

-- Reprocess active imports that previously had tariff-only holds. The
-- original upload owner remains the posting actor, and existing IDs are reused.
do $migration$
declare
  receipt record;
begin
  for receipt in
    select i.id,i.source,u.user_id
    from public.iw29_imports i
    cross join lateral (
      select q.user_id from public.iw29_uploads q where q.import_id=i.id
      order by (q.id::text||'.xlsx'=i.object_path) desc,q.id limit 1
    ) u
    where i.archived_at is null and exists(
      select from public.iw29_snapshots s
      join public.iw29_bbm_review r on r.source=s.source and r.snapshot_key=s.snapshot_key
      where s.source=i.source and s.import_id=i.id
        and r.reason='Tarif BBM belum tersedia atau bertentangan pada tanggal notifikasi.'
    )
    order by i.source,i.exported_at,i.id
  loop
    update public.iw29_imports set counts=counts
      || public.bbm_record_iw29(receipt.source,receipt.user_id,receipt.id,'[]'::jsonb)
    where id=receipt.id;
  end loop;
end
$migration$;

notify pgrst,'reload schema';

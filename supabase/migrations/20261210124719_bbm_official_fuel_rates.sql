create table public.bbm_official_rates (
  source text not null,
  fuel text not null check (fuel in ('Pertamax','Dexlite')),
  effective_on date not null check (effective_on between date '2000-01-01' and date '2099-12-31'),
  rate numeric(12,2) not null check (rate > 0 and rate <= 1000000000),
  reference text not null check (length(btrim(reference)) between 1 and 300),
  revision integer not null default 1,
  updated_at timestamptz not null default clock_timestamp(),
  primary key(source,fuel,effective_on)
);

create table public.bbm_official_rate_events (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  fuel text not null,
  effective_on date not null,
  revision integer not null,
  previous jsonb,
  current_value jsonb not null,
  repriced integer not null,
  actor uuid not null references auth.users(id),
  recorded_at timestamptz not null default clock_timestamp(),
  foreign key(source,fuel,effective_on) references public.bbm_official_rates(source,fuel,effective_on),
  unique(source,fuel,effective_on,revision)
);
create index bbm_official_rate_events_recent on public.bbm_official_rate_events(source,recorded_at desc,id);
alter table public.bbm_official_rates enable row level security;
alter table public.bbm_official_rate_events enable row level security;
revoke all on public.bbm_official_rates,public.bbm_official_rate_events from public,anon,authenticated,service_role;
grant select,insert,update on public.bbm_official_rates to service_role;
grant select,insert on public.bbm_official_rate_events to service_role;

-- Import only the prices already used by the application, with their provenance.
insert into public.bbm_official_rates(source,fuel,effective_on,rate,reference)
select c.source,case lower(item->>'fuel') when 'pertamax' then 'Pertamax' else 'Dexlite' end,
  (item->>'day')::date,min((item->>'rate')::numeric),'Tarif bawaan dari katalog Supabase sebelum pengelolaan tarif resmi'
from public.bbm_sheet_current c join public.bbm_sheet_sync s on (s.source,s.id)=(c.source,c.sync_id)
cross join lateral jsonb_array_elements(s.catalog->'rates') item
where lower(item->>'fuel') in ('pertamax','dexlite')
  and (item->>'day')::date between date '2000-01-01' and date '2099-12-31'
group by c.source,lower(item->>'fuel'),(item->>'day')::date
having min((item->>'rate')::numeric)=max((item->>'rate')::numeric)
  and min((item->>'rate')::numeric)>0 and max((item->>'rate')::numeric)<=1000000000
  and min((item->>'rate')::numeric)=round(min((item->>'rate')::numeric),2);

-- Once a fuel has a managed timeline, it never reads rates from the archive.
-- Fallback supports other fuels and sources that have no managed timeline.
create function public.bbm_rate_on(p_source text,p_legacy jsonb,p_fuel text,p_day date)
returns table(rate numeric,rate_since date,fuel text)
language sql stable security invoker set search_path='' as $$
  with managed as materialized (
    select r.fuel from public.bbm_official_rates r
    where r.source=p_source and r.fuel=case lower(p_fuel)
      when 'pertamax' then 'Pertamax' when 'dexlite' then 'Dexlite' end
    limit 1
  )
  select r.rate,r.effective_on,m.fuel from managed m
  left join lateral (
    select a.rate,a.effective_on from public.bbm_official_rates a
    where a.source=p_source and a.fuel=m.fuel and a.effective_on<=p_day
    order by a.effective_on desc limit 1
  ) r on true
  union all
  select t.rate,t.rate_since,t.fuel
  from public.bbm_effective_sap_rate(p_legacy,p_fuel,p_day) t
  where not exists(select from managed);
$$;

create function public.bbm_admin_rate_list(p_source text,p_actor uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan untuk tarif BBM.';
  end if;
  return jsonb_build_object('rates',coalesce((
    select jsonb_agg(to_jsonb(r) order by fuel,effective_on desc) from (
      select fuel,effective_on,rate,reference,revision,
        lead(effective_on) over(partition by fuel order by effective_on) as next_effective_on
      from public.bbm_official_rates where source=p_source
    ) r
  ),'[]'::jsonb),'history',coalesce((
    select jsonb_agg(to_jsonb(e) order by recorded_at desc,id desc) from (
      select id,fuel,effective_on,revision,previous,current_value,repriced,recorded_at
      from public.bbm_official_rate_events where source=p_source
      order by recorded_at desc,id desc limit 30
    ) e
  ),'[]'::jsonb));
end;
$$;

create function public.bbm_admin_rate_save(p_source text,p_actor uuid,p_fuel text,p_effective date,
  p_rate numeric,p_reference text,p_revision integer)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  previous_rate public.bbm_official_rates%rowtype;
  changed public.bbm_official_rates%rowtype;
  next_effective date;
  adjusted integer;
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan untuk tarif BBM.';
  end if;
  p_reference:=btrim(p_reference);
  if p_fuel is null or p_fuel not in ('Pertamax','Dexlite')
    or p_effective is null or p_effective not between date '2000-01-01' and date '2099-12-31'
    or p_rate is null or p_rate<=0 or p_rate>1000000000 or p_rate<>round(p_rate,2)
    or p_reference is null or length(p_reference) not between 1 and 300
    or p_revision is null or p_revision<0 then
    raise sqlstate 'PT400' using message='Periksa jenis BBM, tanggal berlaku, tarif, dan rujukan resmi.';
  end if;
  -- Share the lock held by IW29 imports and manual postings.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  select * into previous_rate from public.bbm_official_rates
    where (source,fuel,effective_on)=(p_source,p_fuel,p_effective);
  if previous_rate.rate=p_rate and previous_rate.reference=p_reference then
    return jsonb_build_object('repriced',0,'already',true);
  end if;
  if coalesce(previous_rate.revision,0)<>p_revision then
    raise sqlstate 'PT409' using message='Tarif pada tanggal tersebut sudah ada atau berubah. Muat ulang sebelum mengoreksi.';
  end if;

  insert into public.bbm_official_rates as r(source,fuel,effective_on,rate,reference)
    values(p_source,p_fuel,p_effective,p_rate,p_reference)
  on conflict(source,fuel,effective_on) do update set
    rate=excluded.rate,reference=excluded.reference,revision=r.revision+1,updated_at=clock_timestamp()
  returning * into changed;
  select min(effective_on) into next_effective from public.bbm_official_rates
    where source=p_source and fuel=p_fuel and effective_on>p_effective;

  update public.bbm_realizations
    set rate=p_rate,rate_since=p_effective,updated_at=clock_timestamp(),updated_by=p_actor,revision=revision+1
    where source=p_source and sap_automatic and lower(fuel)=lower(p_fuel)
      and day>=p_effective and (next_effective is null or day<next_effective)
      and (rate,rate_since) is distinct from (p_rate,p_effective);
  get diagnostics adjusted=row_count;
  insert into public.bbm_official_rate_events(source,fuel,effective_on,revision,previous,current_value,repriced,actor)
    values(p_source,p_fuel,p_effective,changed.revision,
      case when previous_rate.revision is not null then jsonb_build_object('rate',previous_rate.rate,'reference',previous_rate.reference) end,
      jsonb_build_object('rate',changed.rate,'reference',changed.reference),adjusted,p_actor);
  return jsonb_build_object('repriced',adjusted,'already',false);
end;
$$;

-- Keep the deployed master catalog and accounting logic outside the price lookup.
do $billing$
declare
  definition text;
  auto_old constant text := 'public.bbm_effective_sap_rate(catalog.catalog->''rates'',fuel_key,day_at)';
  start_marker constant text := '  select max((item->>''day'')::date) into effective from jsonb_array_elements(catalog.catalog->''rates'')';
  end_marker constant text := '  if inferred_bbm then';
  lookup_start integer;
  lookup_end integer;
begin
  definition:=pg_get_functiondef('public.bbm_record_iw29(text,uuid,uuid,jsonb)'::regprocedure);
  if strpos(definition,auto_old)=0 then raise exception 'Lookup tarif IW29 tidak ditemukan'; end if;
  execute replace(definition,auto_old,'public.bbm_rate_on(p_source,catalog.catalog->''rates'',fuel_key,day_at)');

  definition:=replace(pg_get_functiondef('public.bbm_post(text,uuid,text,jsonb)'::regprocedure),chr(13),'');
  lookup_start:=strpos(definition,start_marker);
  lookup_end:=strpos(definition,end_marker);
  if lookup_start=0 or lookup_end<=lookup_start then raise exception 'Lookup tarif penyaluran tidak ditemukan'; end if;
  definition:=overlay(definition placing $replace$  select t.rate,t.rate_since,t.fuel into price,effective,fuel_key
    from public.bbm_rate_on(p_source,catalog.catalog->'rates',fuel_key,day_at) t;
  if price is null then
    raise sqlstate 'PT400' using message='Tarif aktif belum tersedia atau bertentangan pada tanggal berlaku yang sama.';
  end if;
$replace$ from lookup_start for lookup_end-lookup_start);
  execute replace(definition,'  high_price numeric;'||chr(10),'');

  definition:=pg_get_functiondef('public.bbm_refresh_pending_sap_rates()'::regprocedure);
  if strpos(definition,'public.bbm_effective_sap_rate(c.rates,r.fuel,r.day)')=0 then
    raise exception 'Lookup pengisian biaya historis tidak ditemukan';
  end if;
  execute replace(definition,'public.bbm_effective_sap_rate(c.rates,r.fuel,r.day)',
    'public.bbm_rate_on(new.source,c.rates,r.fuel,r.day)');
end;
$billing$;

revoke all on function public.bbm_rate_on(text,jsonb,text,date),
  public.bbm_admin_rate_list(text,uuid),public.bbm_admin_rate_save(text,uuid,text,date,numeric,text,integer)
  from public,anon,authenticated;
grant execute on function public.bbm_rate_on(text,jsonb,text,date),
  public.bbm_admin_rate_list(text,uuid),public.bbm_admin_rate_save(text,uuid,text,date,numeric,text,integer)
  to service_role;

notify pgrst,'reload schema';

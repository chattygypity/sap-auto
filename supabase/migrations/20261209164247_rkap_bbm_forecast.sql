create table public.rkap_forecast_inputs (
  source text not null,
  lane text not null check (lane in ('sheets','pilot')),
  unit_code text not null,
  fuel text not null check (fuel in ('PERTAMAX','DEXLITE')),
  vehicle_key text not null default '',
  month date not null check (extract(day from month)=1),
  observed_days integer check (observed_days is null or observed_days between 0 and 31 and vehicle_key=''),
  planned_activity numeric check (planned_activity>=0 and planned_activity<=1000000 and scale(planned_activity)<=3),
  tariff numeric check (tariff>0 and tariff<=10000000 and scale(tariff)<=2),
  revision integer not null default 1,
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key(source,lane,unit_code,fuel,vehicle_key,month),
  foreign key (source,unit_code) references public.rkap_units(source,code)
);

create table public.rkap_forecast_odo_samples (
  close_id uuid primary key references public.rkap_vehicle_period_facts(close_id),
  samples jsonb not null
);

alter table public.rkap_forecast_inputs enable row level security;
alter table public.rkap_forecast_odo_samples enable row level security;
revoke all on public.rkap_forecast_inputs,public.rkap_forecast_odo_samples from public,anon,authenticated,service_role;
grant select,insert,update on public.rkap_forecast_inputs to service_role;
grant select,insert on public.rkap_forecast_odo_samples to service_role;

create function public.rkap_freeze_forecast_odometer()
returns trigger language plpgsql set search_path='' as $$
begin
  if not exists(select from public.rkap_period_closes c where c.id=new.close_id and c.lane='pilot') then
    return new;
  end if;
  insert into public.rkap_forecast_odo_samples(close_id,samples)
  select new.close_id,coalesce(jsonb_agg(jsonb_build_object('vehicle_id',f.vehicle_id,
    'unit_code',f.unit_code,'fuel',f.fuel,'liters',f.liters,'km',t.distance_km)
    order by t.id),'[]')
  from public.rkap_period_closes c
  cross join lateral jsonb_to_recordset(new.facts)
    f(id text,vehicle_id uuid,unit_code text,fuel text,day date,liters numeric)
  join public.bbm_realizations b on b.source=c.source and b.id=
    case when f.id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then f.id::uuid end
  join public.odo_trips t on (t.source,t.id)=(b.source,b.odo_trip_id)
    and t.revision=b.odo_trip_revision and t.status='VERIFIED' and t.distance_km>0
  cross join lateral public.rkap_vehicle_match(c.source,f.day,t.plate) m
  where c.id=new.close_id and c.lane='pilot' and f.vehicle_id is not null and f.vehicle_id=m.vehicle_id
    and f.unit_code is not null and f.liters>0
    and (t.start_at at time zone 'Asia/Makassar')::date>=c.month
    and (t.end_at at time zone 'Asia/Makassar')::date<(c.month+interval '1 month')::date
    and f.day between (t.start_at at time zone 'Asia/Makassar')::date and (t.end_at at time zone 'Asia/Makassar')::date
    and not exists(select from public.bbm_realizations other
      where other.source=b.source and other.odo_trip_id=t.id and other.id<>b.id);
  return new;
end
$$;

create trigger rkap_freeze_forecast_odometer after insert on public.rkap_vehicle_period_facts
for each row execute function public.rkap_freeze_forecast_odometer();

create function public.rkap_forecast_authorize(p_source text,p_actor uuid,p_lane text,p_unit text,p_fuel text,p_vehicle uuid)
returns text language plpgsql stable set search_path='' as $$
declare access_role text;
begin
  select role into access_role from public.rkap_members where source=p_source and user_id=p_actor;
  if access_role is null then raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.'; end if;
  if coalesce(p_lane,'') not in ('sheets','pilot') or coalesce(p_fuel,'') not in ('PERTAMAX','DEXLITE') then
    raise sqlstate 'PT400' using message='Pilih sumber dan jenis BBM yang tersedia.';
  end if;
  if not exists(select from public.rkap_units where source=p_source and code=p_unit) or
    (p_vehicle is not null and not exists(select from public.rkap_vehicles where source=p_source and id=p_vehicle)) then
    raise sqlstate 'PT404' using message='Departemen atau kendaraan prognosa tidak ditemukan.';
  end if;
  if p_vehicle is not null and p_lane<>'pilot' then
    raise sqlstate 'PT400' using message='Prognosa per km memakai transaksi Pilot Supabase yang terhubung ke odometer.';
  end if;
  return access_role;
end
$$;

create function public.rkap_forecast_save(p_source text,p_actor uuid,p_lane text,p_unit text,p_fuel text,p_vehicle uuid,
  p_month date,p_revision integer,p_days integer,p_activity numeric,p_tariff numeric)
returns jsonb language plpgsql set search_path='' as $$
declare
  saved public.rkap_forecast_inputs%rowtype;
  vehicle text := coalesce(p_vehicle::text,'');
  days_in_month integer := extract(day from (p_month+interval '1 month')::date-1);
  access_role text := public.rkap_forecast_authorize(p_source,p_actor,p_lane,p_unit,p_fuel,p_vehicle);
begin
  if access_role<>'planner' then raise sqlstate 'PT403' using message='Akses perencana RKAP diperlukan.'; end if;
  if p_month is null or extract(day from p_month)<>1 or p_month<date '2000-01-01' or p_month>=date '2100-01-01'
    or p_revision is null or p_revision<0
    or p_days is not null and (p_vehicle is not null or p_days<0 or p_days>days_in_month)
    or p_activity is not null and (p_activity<0 or p_activity>1000000 or scale(p_activity)>3
      or p_vehicle is null and (p_activity>days_in_month or trunc(p_activity)<>p_activity))
    or p_tariff is not null and (p_tariff<=0 or p_tariff>10000000 or scale(p_tariff)>2) then
    raise sqlstate 'PT400' using message='Periksa hari operasi, aktivitas rencana, tarif dan bulan.';
  end if;
  if p_days is not null and not exists(select from public.rkap_period_closes
    where source=p_source and lane=p_lane and month=p_month) then
    raise sqlstate 'PT409' using message='Hari operasi aktual hanya dapat diisi untuk bulan yang sudah ditutup.';
  end if;
  if p_revision=0 then
    insert into public.rkap_forecast_inputs(source,lane,unit_code,fuel,vehicle_key,month,observed_days,planned_activity,tariff,updated_by)
    values(p_source,p_lane,p_unit,p_fuel,vehicle,p_month,p_days,p_activity,p_tariff,p_actor)
    on conflict do nothing returning * into saved;
  else
    update public.rkap_forecast_inputs set observed_days=p_days,planned_activity=p_activity,tariff=p_tariff,
      revision=revision+1,updated_by=p_actor,updated_at=now()
    where (source,lane,unit_code,fuel,vehicle_key,month,revision)=(p_source,p_lane,p_unit,p_fuel,vehicle,p_month,p_revision)
    returning * into saved;
  end if;
  if saved.source is null then raise sqlstate 'PT409' using message='Asumsi berubah. Muat ulang sebelum menyimpan.'; end if;
  return to_jsonb(saved);
end
$$;

create function public.rkap_forecast_data(p_source text,p_actor uuid,p_lane text,p_unit text,p_fuel text,p_vehicle uuid,
  p_year integer,p_cutoff date,p_version uuid)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  access_role text := public.rkap_forecast_authorize(p_source,p_actor,p_lane,p_unit,p_fuel,p_vehicle);
  fiscal_start date;
  fiscal_end date;
  data_start date;
  version_key uuid := p_version;
begin
  if p_year is null or p_year<2000 or p_year>2099 or p_cutoff is null or extract(day from p_cutoff)<>1
    or (p_cutoff+interval '1 month')::date>(statement_timestamp() at time zone 'Asia/Makassar')::date then
    raise sqlstate 'PT400' using message='Pilih batas data dari bulan yang sudah berakhir di WITA.';
  end if;
  fiscal_start := make_date(p_year,1,1);
  fiscal_end := make_date(p_year+1,1,1);
  if p_cutoff>=fiscal_end or p_cutoff<(fiscal_start-interval '12 months')::date then
    raise sqlstate 'PT400' using message='Batas data harus berada pada tahun prognosa atau tahun sebelumnya.';
  end if;
  data_start := least(fiscal_start,(p_cutoff-interval '24 months')::date);
  if version_key is not null and not exists(select from public.rkap_versions where source=p_source
    and year=p_year and id=version_key and state in ('published','archived')) then
    raise sqlstate 'PT404' using message='Versi RKAP terbit tidak ditemukan untuk tahun ini.';
  end if;
  if version_key is null then
    select id into version_key from public.rkap_versions where source=p_source and year=p_year and state='published';
  end if;

  return (with closes as materialized (
    select distinct on (c.month) c.* from public.rkap_period_closes c
    where c.source=p_source and c.lane=p_lane and c.month between data_start and p_cutoff
    order by c.month,c.revision desc
  ), grouped as (
    select c.month,c.revision,c.id close_id,f.liters,f.cost,f.count,f.unmapped_liters,
      v.close_id is not null has_vehicle_snapshot,o.close_id is not null has_odometer_snapshot,
      paired.km,paired.liters paired_liters,paired.count trips
    from closes c
    left join public.rkap_vehicle_period_facts v on v.close_id=c.id and p_vehicle is not null
    left join public.rkap_forecast_odo_samples o on o.close_id=c.id and p_vehicle is not null
    cross join lateral (
      select coalesce(sum(a.liters) filter(where a.unit_code=p_unit and (p_vehicle is null or a.vehicle_id=p_vehicle)),0) liters,
        coalesce(sum(a.cost) filter(where a.unit_code=p_unit and (p_vehicle is null or a.vehicle_id=p_vehicle)),0) cost,
        count(*) filter(where a.unit_code=p_unit and (p_vehicle is null or a.vehicle_id=p_vehicle)) count,
        coalesce(sum(abs(a.liters)) filter(where a.unit_code is null or
          p_vehicle is not null and a.unit_code=p_unit and a.vehicle_id is null),0) unmapped_liters
      from jsonb_to_recordset(case when p_vehicle is null then c.facts else v.facts end)
        a(unit_code text,vehicle_id uuid,fuel text,liters numeric,cost numeric)
      where a.fuel=p_fuel
    ) f
    cross join lateral (
      select sum(s.km) km,sum(s.liters) liters,count(*) count from jsonb_to_recordset(o.samples)
        s(vehicle_id uuid,unit_code text,fuel text,liters numeric,km integer)
      where s.vehicle_id=p_vehicle and s.unit_code=p_unit and s.fuel=p_fuel
    ) paired
  ), assumptions as (
    select i.month,i.revision,i.observed_days,i.planned_activity,i.tariff,i.updated_at
    from public.rkap_forecast_inputs i
    where (i.source,i.lane,i.unit_code,i.fuel,i.vehicle_key)=(p_source,p_lane,p_unit,p_fuel,coalesce(p_vehicle::text,''))
      and i.month>=data_start and i.month<fiscal_end
  ), budget as (
    select l.month,
      case when p_vehicle is null then l.liters else a.liters end liters,
      case when p_vehicle is null then l.rupiah else a.liters*l.rate end cost
    from public.rkap_plan_lines l left join public.rkap_vehicle_allocations a
      on (a.version_id,a.month,a.unit_code,a.fuel,a.vehicle_id)=(l.version_id,l.month,l.unit_code,l.fuel,p_vehicle)
    where l.version_id=version_key and l.unit_code=p_unit and l.fuel=p_fuel
  )
  select jsonb_build_object(
    'role',access_role,'year',p_year,'cutoff',p_cutoff,'lane',p_lane,'unit',p_unit,'fuel',p_fuel,'vehicle',p_vehicle,
    'version',(select jsonb_build_object('id',id,'version',version) from public.rkap_versions where id=version_key),
    'history',coalesce((select jsonb_agg(to_jsonb(g) order by g.month) from grouped g),'[]'),
    'inputs',coalesce((select jsonb_agg(to_jsonb(i) order by i.month) from assumptions i),'[]'),
    'budget',coalesce((select jsonb_agg(to_jsonb(b) order by b.month) from budget b),'[]')
  ));
end
$$;

revoke all on function public.rkap_freeze_forecast_odometer(),
  public.rkap_forecast_authorize(text,uuid,text,text,text,uuid),
  public.rkap_forecast_save(text,uuid,text,text,text,uuid,date,integer,integer,numeric,numeric),
  public.rkap_forecast_data(text,uuid,text,text,text,uuid,integer,date,uuid) from public,anon,authenticated;
grant execute on function public.rkap_freeze_forecast_odometer(),
  public.rkap_forecast_authorize(text,uuid,text,text,text,uuid),
  public.rkap_forecast_save(text,uuid,text,text,text,uuid,date,integer,integer,numeric,numeric),
  public.rkap_forecast_data(text,uuid,text,text,text,uuid,integer,date,uuid) to service_role;

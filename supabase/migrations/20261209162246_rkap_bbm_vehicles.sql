create table public.rkap_vehicles (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  master_key text not null,
  label text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique(source,master_key),
  unique(source,id)
);

create table public.rkap_vehicle_plates (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  vehicle_id uuid not null,
  plate text not null,
  plate_key text not null check (plate_key ~ '^[A-Z]{1,2}[0-9]{1,4}[A-Z]{0,3}$'),
  valid_from date not null,
  valid_until date check (valid_until > valid_from),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  ended_by uuid,
  ended_at timestamptz,
  foreign key (source,vehicle_id) references public.rkap_vehicles(source,id),
  unique(source,vehicle_id,valid_from)
);
create index rkap_vehicle_plate_lookup on public.rkap_vehicle_plates(source,plate_key,valid_from);

create table public.rkap_vehicle_allocations (
  version_id uuid not null,
  month integer not null,
  unit_code text not null,
  fuel text not null,
  vehicle_id uuid not null references public.rkap_vehicles(id),
  liters numeric not null check (liters between 0 and 100000000 and scale(liters)<=9),
  plate text not null,
  label text not null,
  primary key(version_id,month,unit_code,fuel,vehicle_id),
  foreign key(version_id,month,unit_code,fuel) references public.rkap_plan_lines(version_id,month,unit_code,fuel)
);
create index rkap_vehicle_allocation_vehicle on public.rkap_vehicle_allocations(vehicle_id);

create table public.rkap_vehicle_period_facts (
  close_id uuid primary key references public.rkap_period_closes(id),
  facts jsonb not null
);

alter table public.rkap_vehicles enable row level security;
alter table public.rkap_vehicle_plates enable row level security;
alter table public.rkap_vehicle_allocations enable row level security;
alter table public.rkap_vehicle_period_facts enable row level security;
revoke all on public.rkap_vehicles,public.rkap_vehicle_plates,public.rkap_vehicle_allocations,
  public.rkap_vehicle_period_facts from public,anon,authenticated,service_role;
grant select,insert on public.rkap_vehicles,public.rkap_vehicle_period_facts to service_role;
grant select,insert,update on public.rkap_vehicle_plates to service_role;
grant select,insert,delete on public.rkap_vehicle_allocations to service_role;

create function public.rkap_plate_key(p_plate text)
returns text language sql immutable strict set search_path='' as $$
  select upper(regexp_replace(btrim(p_plate),'[[:space:].-]+','','g'))
$$;

create function public.rkap_master_candidates(p_source text)
returns table(master_key text,plate text,label text,plate_count bigint)
language sql stable set search_path='' as $$
  with source_rows as (
    select upper(btrim(r.code)) master_key,r.name plate,r.detail label
    from public.admin_master_records r where r.source=p_source and r.kind='vehicles' and r.active
    union
    select upper(btrim(item->>'key')),item->>'plate',coalesce(item->>'type','')
    from public.bbm_sheet_current c join public.bbm_sheet_sync s on (s.source,s.id)=(c.source,c.sync_id)
    cross join lateral jsonb_array_elements(s.catalog->'vehicles') item
    where c.source=p_source and coalesce(btrim(item->>'key'),'')<>'' and not exists (
      select from public.admin_master_records r where r.source=p_source and r.kind='vehicles'
        and upper(btrim(r.code))=upper(btrim(item->>'key'))
    )
  )
  select r.*,count(*) over(partition by public.rkap_plate_key(plate)) from source_rows r
$$;

create function public.rkap_vehicle_master(p_source text,p_actor uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  access_role text;
  v public.rkap_vehicles%rowtype;
  alias public.rkap_vehicle_plates%rowtype;
  candidate record;
  start_day date := (p_input->>'from')::date;
  end_day date := (p_input->>'until')::date;
  raw_plate text := btrim(p_input->>'plate');
  normalized text := public.rkap_plate_key(raw_plate);
  existing_plate uuid := (p_input->>'previous')::uuid;
begin
  select role into access_role from public.rkap_members where source=p_source and user_id=p_actor;
  if access_role is null then raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.'; end if;
  if p_action='list' then
    return jsonb_build_object(
      'vehicles',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'master_key',r.master_key,'label',r.label,
        'plates',coalesce((select jsonb_agg(to_jsonb(a)-'source' order by valid_from desc)
          from public.rkap_vehicle_plates a where a.source=p_source and a.vehicle_id=r.id),'[]'))
        order by r.master_key) from public.rkap_vehicles r where r.source=p_source),'[]'),
      'candidates',coalesce((select jsonb_agg(to_jsonb(c) order by plate,master_key)
        from public.rkap_master_candidates(p_source) c),'[]'));
  end if;
  if access_role<>'planner' then raise sqlstate 'PT403' using message='Akses perencana RKAP diperlukan.'; end if;
  if p_action not in ('add','replace','end') then
    raise sqlstate 'PT400' using message='Tindakan nopol tidak dikenal.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('rkap-fleet:'||p_source,0));
  if p_action='end' then
    update public.rkap_vehicle_plates set valid_until=end_day,ended_at=now(),ended_by=p_actor
    where source=p_source and id=existing_plate and valid_until is null and valid_from<end_day returning * into alias;
    if not found then raise sqlstate 'PT409' using message='Nopol sudah berakhir atau tanggal akhir tidak valid.'; end if;
    return to_jsonb(alias);
  end if;
  if start_day is null or normalized is null or normalized !~ '^[A-Z]{1,2}[0-9]{1,4}[A-Z]{0,3}$'
    or length(raw_plate)>40 or (end_day is not null and end_day<=start_day) then
    raise sqlstate 'PT400' using message='Masukkan nopol definitif dan rentang tanggal yang valid.';
  end if;
  if p_input->>'vehicle' is not null then
    select * into v from public.rkap_vehicles where source=p_source and id=(p_input->>'vehicle')::uuid;
    if not found then raise sqlstate 'PT404' using message='Kendaraan RKAP tidak ditemukan.'; end if;
  else
    select min(master_key) master_key,min(label) label,count(*) matches into candidate
    from public.rkap_master_candidates(p_source) where master_key=p_input->>'master';
    if candidate.matches<>1 then raise sqlstate 'PT409' using message='ID master belum tersedia atau ganda.'; end if;
    insert into public.rkap_vehicles(source,master_key,label,created_by)
    values(p_source,candidate.master_key,candidate.label,p_actor) on conflict(source,master_key) do nothing;
    select * into v from public.rkap_vehicles where source=p_source and master_key=candidate.master_key;
  end if;
  if p_action='replace' then
    update public.rkap_vehicle_plates set valid_until=start_day,ended_at=now(),ended_by=p_actor
    where source=p_source and id=existing_plate and vehicle_id=v.id
      and valid_from<start_day and (valid_until is null or start_day<valid_until) returning * into alias;
    if not found then raise sqlstate 'PT409' using message='Jadwal nopol asal berubah atau tanggal ganti tidak valid.'; end if;
  end if;
  if exists(select from public.rkap_vehicle_plates a where a.source=p_source
    and a.valid_from<coalesce(end_day,'infinity'::date) and start_day<coalesce(a.valid_until,'infinity'::date)
    and (a.vehicle_id=v.id or a.plate_key=normalized)) then
    raise sqlstate 'PT409' using message='Rentang nopol bertabrakan dengan nopol atau kendaraan yang sudah terdaftar.';
  end if;
  insert into public.rkap_vehicle_plates(source,vehicle_id,plate,plate_key,valid_from,valid_until,created_by)
  values(p_source,v.id,upper(raw_plate),normalized,start_day,end_day,p_actor) returning * into alias;
  return to_jsonb(alias);
end
$$;

create function public.rkap_vehicle_options(p_source text,p_month date)
returns table(vehicle_id uuid,plate text,label text,master_key text)
language sql stable set search_path='' as $$
  select distinct on (v.id) v.id,a.plate,v.label,v.master_key
  from public.rkap_vehicles v join public.rkap_vehicle_plates a on (a.source,a.vehicle_id)=(v.source,v.id)
  where v.source=p_source and a.valid_from<(p_month+interval '1 month')::date
    and (a.valid_until is null or a.valid_until>p_month)
  order by v.id,a.valid_from desc
$$;

create function public.rkap_vehicle_match(p_source text,p_day date,p_plate text)
returns table(vehicle_id uuid,plate text,label text,vehicle_mapping text)
language sql stable set search_path='' as $$
  with norm as (select public.rkap_plate_key(p_plate) key),
  matches as (
    select p.vehicle_id,p.plate,v.label
    from norm n join public.rkap_vehicle_plates p on p.source=p_source and p.plate_key=n.key
    join public.rkap_vehicles v on (v.source,v.id)=(p.source,p.vehicle_id)
    where n.key~'^[A-Z]{1,2}[0-9]{1,4}[A-Z]{0,3}$' and p.valid_from<=p_day
      and (p.valid_until is null or p_day<p.valid_until)
  ), result as (
    select count(*) n,(array_agg(m.vehicle_id))[1] id,min(m.plate) plate,min(m.label) label from matches m
  )
  select case when r.n=1 then r.id end,case when r.n=1 then r.plate else nullif(btrim(p_plate),'') end,
    case when r.n=1 then r.label end,
    case when coalesce(btrim(p_plate),'')='' then 'missing_plate'
      when n.key !~ '^[A-Z]{1,2}[0-9]{1,4}[A-Z]{0,3}$' then 'invalid_plate'
      when r.n>1 then 'ambiguous_plate' when r.n=1 then 'matched' else 'unmapped_plate' end
  from norm n cross join result r
$$;

create function public.rkap_keep_parent_budget()
returns trigger language plpgsql set search_path='' as $$
begin
  if (new.liters is null or new.liters<old.liters) and exists (
    select 1 from public.rkap_vehicle_allocations a
    where (a.version_id,a.month,a.unit_code,a.fuel)=(new.version_id,new.month,new.unit_code,new.fuel)
    group by a.version_id having new.liters is null or sum(a.liters)>new.liters
  ) then
    raise sqlstate 'PT409' using message=format('Kurangi alokasi kendaraan sebelum mengurangi pagu induk bulan %s, unit %s, %s.',
      new.month,new.unit_code,new.fuel);
  end if;
  return new;
end
$$;

create trigger rkap_parent_allocation_guard before update of liters on public.rkap_plan_lines
for each row execute function public.rkap_keep_parent_budget();

create function public.rkap_copy_vehicle_allocations()
returns trigger language plpgsql set search_path='' as $$
begin
  insert into public.rkap_vehicle_allocations(version_id,month,unit_code,fuel,vehicle_id,liters,plate,label)
  select new.version_id,new.month,new.unit_code,new.fuel,a.vehicle_id,a.liters,o.plate,o.label
  from public.rkap_versions v join public.rkap_vehicle_allocations a on a.version_id=v.parent_id
    and (a.month,a.unit_code,a.fuel)=(new.month,new.unit_code,new.fuel)
  join lateral public.rkap_vehicle_options(v.source,make_date(v.year,new.month,1)) o on o.vehicle_id=a.vehicle_id
  where v.id=new.version_id and v.state='draft' and new.liters is not null;
  return new;
end
$$;

create trigger rkap_vehicle_copy after insert on public.rkap_plan_lines
for each row execute function public.rkap_copy_vehicle_allocations();

create function public.rkap_vehicle_plan(p_source text,p_actor uuid,p_action text,p_id uuid,p_month integer,
  p_unit text,p_fuel text,p_input jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  access_role text;
  v public.rkap_versions%rowtype;
  plan public.rkap_plan_lines%rowtype;
  actual_month date;
  history_month date;
  reference_close uuid;
  updated jsonb;
  previous jsonb;
  available jsonb;
  total numeric;
  history_volume numeric;
begin
  select role into access_role from public.rkap_members where source=p_source and user_id=p_actor;
  if access_role is null then raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.'; end if;
  if p_action not in ('view','save','suggest') then raise sqlstate 'PT400' using message='Tindakan alokasi tidak dikenal.'; end if;
  if p_action<>'view' and access_role<>'planner' then
    raise sqlstate 'PT403' using message='Akses perencana RKAP diperlukan.';
  end if;
  if p_action='save' then
    perform pg_advisory_xact_lock(hashtextextended('rkap-fleet:'||p_source,0));
    select * into v from public.rkap_versions where source=p_source and id=p_id for update;
  else
    select * into v from public.rkap_versions where source=p_source and id=p_id
      and (access_role<>'reader' or state in ('published','archived')) for share;
  end if;
  if v.id is null then raise sqlstate 'PT404' using message='Versi RKAP tidak ditemukan.'; end if;
  select * into plan from public.rkap_plan_lines
  where version_id=v.id and (month,unit_code,fuel)=(p_month,p_unit,p_fuel);
  if not found then raise sqlstate 'PT404' using message='Baris pagu departemen tidak ditemukan.'; end if;
  actual_month := make_date(v.year,p_month,1);
  select coalesce(jsonb_agg(to_jsonb(a) order by plate,vehicle_id),'[]'),coalesce(sum(a.liters),0)
  into previous,total from public.rkap_vehicle_allocations a
  where (a.version_id,a.month,a.unit_code,a.fuel)=(p_id,p_month,p_unit,p_fuel);
  if p_action='view' then
    select coalesce(jsonb_agg(to_jsonb(o) order by plate,vehicle_id),'[]') into available
    from public.rkap_vehicle_options(p_source,actual_month) o;
    return jsonb_build_object('revision',v.revision,'state',v.state,'liters',plan.liters,'rate',plan.rate,
      'allocated',total,'remaining',plan.liters-total,'rows',previous,'available',available);
  end if;
  if v.state<>'draft' or plan.liters is null or plan.rate is null then
    raise sqlstate 'PT409' using message='Alokasi memerlukan draf dengan liter dan tarif induk terisi.';
  end if;
  if p_action='suggest' then
    history_month := (p_input->>'month')::date;
    if history_month is null or extract(day from history_month)<>1 or history_month>=actual_month
      or coalesce(p_input->>'lane','') not in ('sheets','pilot') then
      raise sqlstate 'PT400' using message='Pilih bulan referensi sebelum bulan pagu dan satu sumber realisasi.';
    end if;
    select c.id into reference_close from public.rkap_period_closes c
    where c.source=p_source and c.lane=p_input->>'lane' and c.month=history_month order by c.revision desc limit 1;
    if not exists(select from public.rkap_vehicle_period_facts where close_id=reference_close) then
      raise sqlstate 'PT409' using message='Referensi belum memiliki penutupan dengan pemetaan kendaraan.';
    end if;
    with volumes as (
      select f.vehicle_id,sum(greatest(f.liters,0)) liters
      from public.rkap_vehicle_period_facts b cross join lateral jsonb_to_recordset(b.facts)
        f(vehicle_id uuid,unit_code text,fuel text,liters numeric)
      where b.close_id=reference_close and f.unit_code=p_unit and f.fuel=p_fuel
      group by f.vehicle_id
    ), weight as (
      select coalesce(sum(liters),0) total from volumes
    ), proposals as (
      select o.vehicle_id,o.plate,o.label,trunc(plan.liters*x.liters/nullif(w.total,0),9) liters
      from volumes x cross join weight w
      join lateral public.rkap_vehicle_options(p_source,actual_month) o on true
      where x.vehicle_id=o.vehicle_id and x.liters>0
    )
    select (select w.total from weight w),coalesce(jsonb_agg(to_jsonb(s) order by s.plate,s.vehicle_id),'[]'),
      coalesce(sum(s.liters),0) into history_volume,updated,total from proposals s;
    return jsonb_build_object('rows',updated,'historic_liters',history_volume,'remaining',plan.liters-total,
      'close_id',reference_close);
  end if;
  if (p_input->>'revision')::integer is distinct from v.revision then
    raise sqlstate 'PT409' using message='Draf berubah. Muat ulang sebelum menyimpan alokasi.';
  end if;
  if jsonb_typeof(p_input->'rows') is distinct from 'array' or jsonb_array_length(p_input->'rows')>500 then
    raise sqlstate 'PT400' using message='Daftar alokasi tidak valid.';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_input->'rows') x(vehicle_id uuid,liters numeric)
    left join public.rkap_vehicle_options(p_source,actual_month) o using(vehicle_id)
    where o.vehicle_id is null or x.liters is null or x.liters<0 or scale(x.liters)>9
  ) or exists(
    select 1 from jsonb_to_recordset(p_input->'rows') x(vehicle_id uuid) group by vehicle_id having count(*)>1
  ) then
    raise sqlstate 'PT400' using message='Periksa kendaraan, duplikasi, dan liter alokasi.';
  end if;
  select coalesce(sum(x.liters),0) into total from jsonb_to_recordset(p_input->'rows') x(liters numeric);
  if total>plan.liters then raise sqlstate 'PT409' using message='Total alokasi melebihi pagu liter departemen.'; end if;
  delete from public.rkap_vehicle_allocations a where (a.version_id,a.month,a.unit_code,a.fuel)=(p_id,p_month,p_unit,p_fuel);
  insert into public.rkap_vehicle_allocations(version_id,month,unit_code,fuel,vehicle_id,liters,plate,label)
  select p_id,p_month,p_unit,p_fuel,x.vehicle_id,x.liters,o.plate,o.label
  from jsonb_to_recordset(p_input->'rows') x(vehicle_id uuid,liters numeric)
  join public.rkap_vehicle_options(p_source,actual_month) o using(vehicle_id);
  update public.rkap_versions set revision=revision+1 where id=p_id returning * into v;
  insert into public.rkap_events(version_id,actor,action,revision,detail)
  values(p_id,p_actor,'vehicle_allocation',v.revision,jsonb_build_object('month',p_month,'unit',p_unit,
    'fuel',p_fuel,'prior_lines',previous,'lines',p_input->'rows'));
  return jsonb_build_object('revision',v.revision,'allocated',total,'remaining',plan.liters-total);
end
$$;

create function public.rkap_freeze_vehicles()
returns trigger language plpgsql set search_path='' as $$
begin
  insert into public.rkap_vehicle_period_facts(close_id,facts)
  select new.id,coalesce(jsonb_agg(f.value||jsonb_build_object('vehicle_id',m.vehicle_id,
    'vehicle_plate',m.plate,'vehicle_label',m.label,'vehicle_mapping',m.vehicle_mapping)
    order by f.ordinality),'[]')
  from jsonb_array_elements(new.facts) with ordinality f
  cross join lateral public.rkap_vehicle_match(new.source,(f.value->>'day')::date,f.value->>'plate') m;
  return new;
end
$$;

create trigger rkap_freeze_vehicle_mapping after insert on public.rkap_period_closes
for each row execute function public.rkap_freeze_vehicles();

alter function public.rkap_close_month(text,uuid,text,date,text,text,boolean) rename to rkap_close_month_phase2;

create function public.rkap_close_month(p_source text,p_actor uuid,p_lane text,p_month date,
  p_token text,p_reason text,p_include_pending boolean)
returns jsonb language plpgsql set search_path='' as $$
declare
  preview jsonb;
  mapping jsonb;
  manifest text;
begin
  if p_token is not null then
    if not exists(select from public.rkap_members where source=p_source and user_id=p_actor and role='approver') then
      raise sqlstate 'PT403' using message='Akses penyetuju RKAP diperlukan.';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('rkap-fleet:'||p_source,0));
  end if;
  preview := public.rkap_close_month_phase2(p_source,p_actor,p_lane,p_month,null,null,false);
  select coalesce(jsonb_agg(to_jsonb(a) order by id),'[]') into mapping
  from public.rkap_vehicle_plates a where a.source=p_source and a.valid_from<(p_month+interval '1 month')::date
    and (a.valid_until is null or a.valid_until>p_month);
  manifest := encode(sha256(convert_to(jsonb_build_array(preview->>'token',mapping)::text,'UTF8')),'hex');
  if p_token is null then return preview||jsonb_build_object('token',manifest); end if;
  if p_token<>manifest then raise sqlstate 'PT409' using message='Data atau pemetaan berubah. Periksa ulang pratinjau tutup bulan.'; end if;
  return public.rkap_close_month_phase2(p_source,p_actor,p_lane,p_month,preview->>'token',p_reason,p_include_pending);
end
$$;

revoke all on function public.rkap_plate_key(text),public.rkap_master_candidates(text),
  public.rkap_vehicle_master(text,uuid,text,jsonb),public.rkap_vehicle_options(text,date),
  public.rkap_vehicle_match(text,date,text),public.rkap_keep_parent_budget(),public.rkap_copy_vehicle_allocations(),
  public.rkap_vehicle_plan(text,uuid,text,uuid,integer,text,text,jsonb),public.rkap_freeze_vehicles(),
  public.rkap_close_month(text,uuid,text,date,text,text,boolean) from public,anon,authenticated;
grant execute on function public.rkap_plate_key(text),public.rkap_master_candidates(text),
  public.rkap_vehicle_master(text,uuid,text,jsonb),public.rkap_vehicle_options(text,date),
  public.rkap_vehicle_match(text,date,text),public.rkap_keep_parent_budget(),public.rkap_copy_vehicle_allocations(),
  public.rkap_vehicle_plan(text,uuid,text,uuid,integer,text,text,jsonb),public.rkap_freeze_vehicles(),
  public.rkap_close_month(text,uuid,text,date,text,text,boolean) to service_role;

create function public.rkap_vehicle_report(p_source text,p_actor uuid,p_lane text,p_month date,p_unit text,p_fuel text,
  p_version uuid,p_close uuid,p_vehicle text,p_offset integer,p_limit integer)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  closed public.rkap_period_closes%rowtype;
  budget public.rkap_versions%rowtype;
  sheet public.bbm_sheet_sync%rowtype;
  local_today date := (statement_timestamp() at time zone 'Asia/Makassar')::date;
  next_month date := (p_month+interval '1 month')::date;
  until_day date;
  period_state text;
  frozen jsonb;
begin
  if not exists(select from public.rkap_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.';
  end if;
  if p_lane is null or p_lane not in ('sheets','pilot') or p_month is null or extract(day from p_month)<>1
    or p_month<date '2000-01-01' or p_month>=date '2100-01-01' then
    raise sqlstate 'PT400' using message='Periode atau sumber laporan kendaraan tidak valid.';
  end if;
  select * into closed from public.rkap_period_closes
  where source=p_source and lane=p_lane and month=p_month and (p_close is null or id=p_close)
  order by revision desc limit 1;
  if p_close is not null and closed.id is null then
    raise sqlstate 'PT404' using message='Revisi tutup bulan tidak ditemukan.';
  end if;
  if p_version is not null or closed.version_id is not null then
    select * into budget from public.rkap_versions where id=coalesce(p_version,closed.version_id)
      and source=p_source and year=extract(year from p_month) and state in ('published','archived');
    if not found then raise sqlstate 'PT404' using message='Versi RKAP terbit tidak ditemukan untuk tahun ini.'; end if;
  else
    select * into budget from public.rkap_versions
    where source=p_source and year=extract(year from p_month) and state='published';
  end if;
  if p_lane='sheets' then
    select s.* into sheet from public.bbm_sheet_current c join public.bbm_sheet_sync s
      on (s.source,s.id)=(c.source,c.sync_id) where c.source=p_source;
  end if;
  if closed.id is not null then
    period_state := 'closed';
    until_day := next_month;
    select facts into frozen from public.rkap_vehicle_period_facts where close_id=closed.id;
  elsif p_month>local_today then
    period_state := 'future';
  elsif p_lane='sheets' and sheet.id is null then
    period_state := 'unavailable';
  else
    period_state := 'open';
    until_day := least(next_month,local_today+1,(sheet.captured_at at time zone 'Asia/Makassar')::date+1);
  end if;

  return (with raw as materialized (
    select f.id,f.tie,f.day,f.notif,f.sap_order,f.unit,f.dept,f.category,f.fuel,f.liters,f.cost,f.plate,f.status,
      f.unit_code,m.vehicle_id,m.plate vehicle_plate,m.label vehicle_label,m.vehicle_mapping
    from public.rkap_actual_facts(p_source,p_lane,sheet.id,p_month,until_day) f
    cross join lateral public.rkap_vehicle_match(p_source,f.day,f.plate) m where closed.id is null
    union all
    select f.id,f.tie,f.day,f.notif,f.sap_order,f.unit,f.dept,f.category,f.fuel,f.liters,f.cost,f.plate,f.status,
      f.unit_code,f.vehicle_id,coalesce(f.vehicle_plate,nullif(btrim(f.plate),'')),f.vehicle_label,
      coalesce(f.vehicle_mapping,'before_vehicle_close')
    from jsonb_to_recordset(coalesce(frozen,closed.facts,'[]'))
      f(id text,tie integer,day date,notif text,sap_order text,unit text,dept text,category text,fuel text,
        liters numeric,cost numeric,plate text,status text,unit_code text,vehicle_id uuid,vehicle_plate text,
        vehicle_label text,vehicle_mapping text)
    where closed.id is not null
  ), parents as materialized (
    select b.unit_code,b.fuel,u->>'label' label,b.liters,b.rate,b.rupiah
    from public.rkap_plan_lines b
    join lateral jsonb_array_elements(budget.catalog) u on u->>'code'=b.unit_code
    where b.version_id=budget.id and b.month=extract(month from p_month)
      and (p_unit='' or b.unit_code=p_unit) and (p_fuel='' or b.fuel=p_fuel)
  ), children as materialized (
    select a.*,a.liters*b.rate cost,b.label unit_label from parents b
    join public.rkap_vehicle_allocations a on a.version_id=budget.id and a.month=extract(month from p_month)
      and (a.unit_code,a.fuel)=(b.unit_code,b.fuel)
  ), actual as materialized (
    select r.*,coalesce(r.unit_code,'__unmapped__') code,
      coalesce(r.vehicle_id::text,r.vehicle_mapping||':'||coalesce(public.rkap_plate_key(r.plate),'')) vehicle_key
    from raw r
    where (p_unit='' or p_unit=coalesce(r.unit_code,'__unmapped__')) and (p_fuel='' or r.fuel=p_fuel)
  ), grouped as (
    select code,fuel,vehicle_key,(array_agg(vehicle_id))[1] vehicle_id,max(vehicle_label) label,
      string_agg(distinct vehicle_plate,', ' order by vehicle_plate) plate,min(vehicle_mapping) vehicle_mapping,
      count(*) count,sum(liters) liters,sum(cost) cost
    from actual
    where p_vehicle='' or p_vehicle=vehicle_id::text or p_vehicle='unresolved' and vehicle_id is null
    group by code,fuel,vehicle_key
  ), allocated as (
    select * from children where p_vehicle='' or p_vehicle=vehicle_id::text
  ), comparisons as materialized (
    select coalesce(a.vehicle_id,b.vehicle_id) vehicle_id,coalesce(a.plate,b.plate) plate,coalesce(a.label,b.label) label,
      coalesce(a.code,b.unit_code) unit_code,
      coalesce(b.unit_label,(select p.label from parents p where (p.unit_code,p.fuel)=(a.code,a.fuel)),
        (select u.label from public.rkap_units u where u.source=p_source and u.code=a.code),'Belum dipetakan') unit_label,
      coalesce(a.fuel,b.fuel) fuel,coalesce(a.vehicle_mapping,'matched') vehicle_mapping,
      b.liters allocation_liters,b.cost allocation_cost,a.liters,a.cost,coalesce(a.count,0) count
    from allocated b full join grouped a on (a.code,a.fuel,a.vehicle_id)=(b.unit_code,b.fuel,b.vehicle_id)
  ), balances as (
    select b.unit_code,b.fuel,b.label,b.liters,b.rupiah,
      coalesce(sum(a.liters),0) allocated_liters,b.liters-coalesce(sum(a.liters),0) unallocated_liters,
      coalesce(sum(a.cost),0) allocated_cost,b.rupiah-coalesce(sum(a.cost),0) unallocated_cost
    from parents b left join children a on (b.unit_code,b.fuel)=(a.unit_code,a.fuel)
    group by b.unit_code,b.fuel,b.label,b.liters,b.rupiah
  ), comparable_totals as (
    select sum(a.allocation_liters) allocation_liters,sum(a.allocation_cost) allocation_cost,
      case when period_state='closed' then coalesce(sum(a.liters),0) else sum(a.liters) end liters,
      case when period_state='closed' then coalesce(sum(a.cost),0) else sum(a.cost) end cost,
      coalesce(sum(a.count),0) count,
      coalesce(sum(a.count) filter (where a.vehicle_id is null),0) unresolved,
      coalesce(sum(a.count) filter (where a.vehicle_id is not null and a.allocation_liters is null),0) unallocated,
      coalesce(sum(a.liters) filter (where a.allocation_liters is null),0) outside_liters,
      coalesce(sum(a.cost) filter (where a.allocation_cost is null),0) outside_cost
    from comparisons a
  ), details as materialized (
    select * from actual
    where p_vehicle='' or p_vehicle=vehicle_id::text or p_vehicle='unresolved' and vehicle_id is null
  ), detail_page as (
    select * from details order by day desc,tie desc,id limit least(greatest(p_limit,0),5000) offset greatest(p_offset,0)
  )
  select jsonb_build_object(
    'month',p_month,'version',budget.version,'version_id',budget.id,'close_id',closed.id,'close_revision',closed.revision,
    'frozen',frozen is not null,'state',period_state,'cutoff',until_day-1,
    'balances',coalesce((select jsonb_agg(to_jsonb(b) order by b.label,b.unit_code,b.fuel) from balances b),'[]'),
    'totals',(select to_jsonb(t) from comparable_totals t),
    'vehicles',coalesce((select jsonb_agg(to_jsonb(r) order by r.plate,r.vehicle_id,r.unit_label,r.unit_code,r.fuel)
      from (select a.vehicle_id,a.plate,a.label,a.unit_code,a.unit_label,a.fuel,a.vehicle_mapping,a.allocation_liters,a.allocation_cost,
        case when period_state='closed' then coalesce(a.liters,0) else a.liters end liters,
        case when period_state='closed' then coalesce(a.cost,0) else a.cost end cost,a.count
        from comparisons a) r),'[]'),
    'vehicle_options',coalesce((select jsonb_agg(to_jsonb(o) order by o.plate,o.vehicle_id) from (
      select vehicle_id,max(plate) plate,max(label) label from(
        select vehicle_id,vehicle_plate plate,vehicle_label label from actual where vehicle_id is not null
        union all select vehicle_id,plate,label from children
      ) options group by vehicle_id
    ) o),'[]'),
    'detail_count',(select count(*) from details),
    'detail_digest',(select encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) order by day desc,tie desc,id),'[]')::text,
      'UTF8')),'hex') from details d),
    'rows',coalesce((select jsonb_agg(to_jsonb(d)-'tie' order by day desc,tie desc,id) from detail_page d),'[]')
  ));
end
$$;

revoke all on function public.rkap_vehicle_report(text,uuid,text,date,text,text,uuid,uuid,text,integer,integer)
  from public,anon,authenticated;
grant execute on function public.rkap_vehicle_report(text,uuid,text,date,text,text,uuid,uuid,text,integer,integer)
  to service_role;

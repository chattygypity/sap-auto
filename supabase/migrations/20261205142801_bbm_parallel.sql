create table public.bbm_sheet_sync (
  id uuid primary key,
  source text not null,
  workbook_hash text not null check (workbook_hash ~ '^[a-f0-9]{64}$'),
  captured_at timestamptz not null,
  expected_rows integer not null check (expected_rows >= 0),
  catalog jsonb not null,
  report_month date not null,
  published_at timestamptz,
  unique (source, id)
);

create table public.bbm_sheet_current (
  source text primary key,
  sync_id uuid not null unique,
  foreign key (source, sync_id) references public.bbm_sheet_sync(source, id)
);

create table public.bbm_sheet_rows (
  sync_id uuid not null references public.bbm_sheet_sync(id) on delete cascade,
  sheet_row integer not null check (sheet_row >= 3),
  legacy_id text not null,
  day date not null,
  notif text not null,
  sap_order text not null,
  unit text not null,
  dept text not null,
  category text not null,
  fuel text not null,
  liters numeric not null,
  cost numeric not null,
  plate text not null,
  sap_status text not null,
  origin text not null,
  primary key (sync_id, sheet_row)
);

create index bbm_sheet_period on public.bbm_sheet_rows (sync_id, day desc, sheet_row desc);
create index bbm_sheet_notif on public.bbm_sheet_rows (sync_id, notif);
create index bbm_sheet_order on public.bbm_sheet_rows (sync_id, sap_order) where sap_order <> '';

create table public.bbm_realizations (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  request_id uuid not null,
  actor_id uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid not null references auth.users(id),
  revision integer not null default 1,
  version_snapshot text,
  origin text not null check (origin in ('Manual','SAP')),
  status text not null check (status in ('TERCATAT','SAP_MENYUSUL','DISETUJUI')),
  day date not null,
  sap_day date,
  notif text not null check (notif ~ '^[0-9]{6,20}$'),
  sap_order text check (sap_order ~ '^[0-9]{5,20}$'),
  sap_status text not null,
  requester text not null check (length(requester) between 1 and 160),
  unit text not null,
  dept text not null,
  category text not null check (category in ('Dinas','Pribadi')),
  fuel text not null,
  liters numeric not null check (liters > 0 and liters <= 1000000),
  rate numeric not null check (rate > 0 and rate <= 1000000000),
  rate_since date not null,
  cost numeric generated always as (round(liters * rate,0)) stored,
  driver text not null,
  plate text not null,
  vehicle_type text not null,
  destination text not null check (length(destination) between 1 and 240),
  odo_start integer check (odo_start >= 0),
  odo_end integer check (odo_end >= 0),
  note text not null check (length(note) <= 500),
  unique (source, request_id),
  unique (source, notif),
  unique (source, sap_order),
  check (odo_end >= odo_start)
);
create index bbm_native_period on public.bbm_realizations (source, day desc, id);
create index bbm_native_actor on public.bbm_realizations (actor_id);
create index bbm_native_updated_by on public.bbm_realizations (updated_by);

alter table public.bbm_sheet_sync enable row level security;
alter table public.bbm_sheet_current enable row level security;
alter table public.bbm_sheet_rows enable row level security;
alter table public.bbm_realizations enable row level security;

revoke all on public.bbm_sheet_sync,public.bbm_sheet_current,public.bbm_sheet_rows,public.bbm_realizations
  from public,anon,authenticated;
grant select on public.bbm_sheet_sync,public.bbm_sheet_current,public.bbm_sheet_rows to service_role;
grant select,insert,update on public.bbm_realizations to service_role;

create function public.bbm_publish_sheet_snapshot(p_sync uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  incoming public.bbm_sheet_sync%rowtype;
  prior public.bbm_sheet_sync%rowtype;
  actual integer;
  conflicts integer;
begin
  select * into strict incoming from public.bbm_sheet_sync where id=p_sync;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||incoming.source,0));
  select * into incoming from public.bbm_sheet_sync where id=p_sync for update;
  select s.* into prior from public.bbm_sheet_sync s
  join public.bbm_sheet_current c on c.sync_id=s.id where c.source=incoming.source;
  if found and (prior.workbook_hash<>incoming.workbook_hash or prior.captured_at>incoming.captured_at
    or (prior.captured_at=incoming.captured_at and prior.id<>p_sync)) then
    raise sqlstate 'PT409' using message='Workbook berbeda atau salinan lebih lama dari salinan aktif.';
  end if;
  select count(*) into actual from public.bbm_sheet_rows where sync_id=p_sync;
  if actual<>incoming.expected_rows then
    raise sqlstate 'PT409' using message='Jumlah baris salinan Sheets belum lengkap.';
  end if;
  select count(*) into conflicts from public.bbm_realizations n
    where n.source=incoming.source and exists(
      select from public.bbm_sheet_rows h where h.sync_id=p_sync
      and (h.notif=n.notif or (h.sap_order<>'' and h.sap_order=n.sap_order)));
  update public.bbm_sheet_sync set published_at=coalesce(published_at,clock_timestamp()) where id=p_sync;
  insert into public.bbm_sheet_current values(incoming.source,p_sync)
    on conflict(source) do update set sync_id=excluded.sync_id;
  return jsonb_build_object('rows',actual,'pilot_overlap',conflicts,'captured_at',incoming.captured_at);
end
$$;

create function public.bbm_post(p_source text,p_actor uuid,p_action text,p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  membership text;
  catalog public.bbm_sheet_sync%rowtype;
  entry public.bbm_realizations%rowtype;
  snap public.iw29_snapshots%rowtype;
  unit_item jsonb;
  vehicle_item jsonb;
  driver_item jsonb;
  effective date;
  price numeric;
  high_price numeric;
  ref text := trim(coalesce(p_args->>'notif',''));
  order_no text := nullif(trim(coalesce(p_args->>'order','')),'');
  sap_state text := upper(trim(coalesce(p_args->>'sapStatus','')));
  sap_approved boolean;
  fuel_key text := trim(coalesce(p_args->>'fuel',''));
  day_at date := (p_args->>'day')::date;
  qty numeric := (p_args->>'liters')::numeric;
  decision text;
  current_wita date := (clock_timestamp() at time zone 'Asia/Makassar')::date;
begin
  select role into membership from public.iw29_members where user_id=p_actor;
  if membership is null or (p_action<>'manual' and membership<>'reviewer') then
    raise sqlstate 'PT403' using message='Peran akun tidak memberi akses untuk aksi BBM ini.';
  end if;
  if p_action not in ('manual','approve','complete') then
    raise sqlstate 'PT400' using message='Aksi realisasi tidak valid.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  if p_action<>'complete' then
    select * into entry from public.bbm_realizations where source=p_source and request_id=(p_args->>'requestId')::uuid;
    if found then
      if entry.actor_id<>p_actor then raise sqlstate 'PT409' using message='ID pengiriman sudah digunakan.'; end if;
      return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'already',true);
    end if;
  end if;
  select s.* into catalog from public.bbm_sheet_sync s join public.bbm_sheet_current c on s.id=c.sync_id
    where c.source=p_source;
  if not found then raise sqlstate 'PT409' using message='Master dan riwayat Sheets belum tersedia.'; end if;

  if p_action='complete' then
    select * into entry from public.bbm_realizations where source=p_source and id=(p_args->>'id')::uuid;
    if not found then raise sqlstate 'PT404' using message='Realisasi BBM tidak ditemukan.'; end if;
    if entry.sap_order is not distinct from order_no and entry.sap_status=sap_state and entry.origin='SAP' then
      return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'already',true);
    end if;
    if entry.status<>'SAP_MENYUSUL' or entry.revision is distinct from (p_args->>'revision')::integer then
      raise sqlstate 'PT409' using message='Realisasi sudah berubah. Muat ulang laporan.';
    end if;
    ref:=entry.notif;
  elsif p_action='approve' then
    if p_args->'delivered' is distinct from 'true'::jsonb then
      raise sqlstate 'PT400' using message='Konfirmasikan bahwa BBM sudah disalurkan.';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:'||p_source,0));
    select * into snap from public.iw29_candidates where source=p_source and snapshot_key=p_args->>'snapshot'
      and indication and valid_notif;
    if not found then raise sqlstate 'PT409' using message='Kandidat BBM berubah atau tidak tersedia.'; end if;
    ref:=snap.notif;
    if snap.status='SIAP' then
      order_no:=nullif(snap.data->>'order','');
      sap_state:=coalesce(snap.data->>'userStatus','');
      fuel_key:=coalesce(snap.data->>'fuel','');
      qty:=(snap.data->>'liters')::numeric;
    end if;
  else
    sap_state:='';
  end if;

  if ref !~ '^[0-9]{6,20}$' or (order_no is not null and order_no !~ '^[0-9]{5,20}$')
    or (p_action='manual' and order_no is null)
    or (sap_state<>'' and sap_state !~ '^[A-Z0-9][A-Z0-9 /._-]{0,49}$') then
    raise sqlstate 'PT400' using message='Periksa nomor notifikasi, order, dan status SAP.';
  end if;
  if exists (select from public.bbm_sheet_rows where sync_id=catalog.id and
      (notif=ref or (order_no is not null and sap_order=order_no))) then
    raise sqlstate 'PT409' using message='Notifikasi atau order sudah tercatat pada salinan Google Sheets.';
  end if;
  if exists (select from public.bbm_realizations r where r.source=p_source and r.id is distinct from entry.id
      and (r.notif=ref or (order_no is not null and r.sap_order=order_no))) then
    raise sqlstate 'PT409' using message='Notifikasi atau order sudah tercatat pada realisasi Supabase.';
  end if;

  sap_approved := sap_state ~ '(^|[[:space:]])APPR($|[[:space:]])'
    and sap_state !~ '(^|[[:space:]])NOAP($|[[:space:]])';
  decision := case when p_action='manual' then 'TERCATAT'
    when order_no is not null and sap_approved then 'DISETUJUI' else 'SAP_MENYUSUL' end;
  if p_action='complete' then
    update public.bbm_realizations set sap_order=order_no,sap_status=sap_state,status=decision,
      updated_at=clock_timestamp(),updated_by=p_actor,revision=revision+1 where id=entry.id returning * into entry;
    return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision);
  end if;

  if day_at is null or day_at<date '2000-01-01' or day_at>current_wita
    or day_at < nullif(snap.data->>'day','')::date or qty is null or not (qty between 0.000001 and 1000000) then
    raise sqlstate 'PT400' using message='Periksa tanggal penyaluran WITA dan jumlah liter.';
  end if;
  select item into unit_item from jsonb_array_elements(catalog.catalog->'units') item
    where upper(item->>'unit')=upper(p_args->>'unit');
  select item into vehicle_item from jsonb_array_elements(catalog.catalog->'vehicles') item
    where item->>'key'=p_args->>'vehicle';
  select item into driver_item from jsonb_array_elements(catalog.catalog->'drivers') item
    where upper(item->>'name')=upper(p_args->>'driver');
  if unit_item is null or vehicle_item is null or driver_item is null then
    raise sqlstate 'PT400' using message='Pilih unit, kendaraan, dan pengemudi aktif dari master.';
  end if;
  select max((item->>'day')::date) into effective from jsonb_array_elements(catalog.catalog->'rates') item
    where upper(item->>'fuel')=upper(fuel_key) and (item->>'day')::date<=day_at;
  select min((item->>'rate')::numeric),max((item->>'rate')::numeric),min(item->>'fuel') into price,high_price,fuel_key
    from jsonb_array_elements(catalog.catalog->'rates') item where upper(item->>'fuel')=upper(fuel_key)
      and (item->>'day')::date=effective;
  if price is null or price<>high_price then
    raise sqlstate 'PT400' using message='Tarif aktif belum tersedia atau bertentangan pada tanggal berlaku yang sama.';
  end if;
  insert into public.bbm_realizations(source,request_id,actor_id,updated_by,version_snapshot,origin,status,day,sap_day,
    notif,sap_order,sap_status,requester,unit,dept,category,fuel,liters,rate,rate_since,driver,plate,vehicle_type,
    destination,odo_start,odo_end,note)
  values(p_source,(p_args->>'requestId')::uuid,p_actor,p_actor,snap.snapshot_key,
    case when p_action='manual' then 'Manual' else 'SAP' end,decision,day_at,nullif(snap.data->>'day','')::date,
    ref,order_no,sap_state,trim(p_args->>'requester'),unit_item->>'unit',unit_item->>'dept',p_args->>'category',fuel_key,
    qty,price,effective,driver_item->>'name',vehicle_item->>'plate',coalesce(vehicle_item->>'type',''),
    trim(p_args->>'destination'),(p_args->>'odoStart')::integer,(p_args->>'odoEnd')::integer,coalesce(trim(p_args->>'note'),''))
  returning * into entry;
  return jsonb_build_object('id',entry.id,'status',entry.status,'revision',entry.revision,'cost',entry.cost);
end
$$;

revoke all on function public.bbm_publish_sheet_snapshot(uuid),public.bbm_post(text,uuid,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.bbm_post(text,uuid,text,jsonb) to service_role;

create function public.bbm_report(p_source text,p_lane text,p_month date,p_dept text,p_fuel text,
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
  from public.bbm_sheet_rows h where p_lane='sheets' and h.sync_id=(select id from picked)
  union all
  select n.id::text,n.day,n.notif,coalesce(n.sap_order,''),n.unit,n.dept,n.category,n.fuel,n.liters,n.cost,n.plate,
    n.sap_status,n.origin,n.status,n.revision,0
  from public.bbm_realizations n where p_lane='pilot' and n.source=p_source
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
), overlap as (
  select count(*) n from public.bbm_realizations r where r.source=p_source
    and exists(select from public.bbm_sheet_rows s where s.sync_id=(select id from picked)
      and (s.notif=r.notif or (s.sap_order<>'' and s.sap_order=r.sap_order)))
)
select jsonb_build_object(
  'summary',(select to_jsonb(t) from totals t),
  'departments',coalesce((select jsonb_agg(to_jsonb(d) order by d.name) from departments d),'[]'::jsonb),
  'units',coalesce((select jsonb_agg(to_jsonb(u)-'total' order by u.total,u.name) from units u),'[]'::jsonb),
  'trend',(select jsonb_agg(to_jsonb(t) order by t.month) from trend t),
  'rows',coalesce((select jsonb_agg(to_jsonb(d)-'tie' order by d.day desc,d.tie desc,d.id) from details d),'[]'::jsonb),
  'capturedAt',(select captured_at from picked),'overlap',(select n from overlap),
  'departmentsAvailable',coalesce((select jsonb_agg(distinct dept order by dept) from all_rows),'[]'::jsonb),
  'fuelsAvailable',coalesce((select jsonb_agg(distinct fuel order by fuel) from all_rows),'[]'::jsonb),
  'categoriesAvailable',coalesce((select jsonb_agg(distinct category order by category) from all_rows),'[]'::jsonb)
);
$$;
revoke all on function public.bbm_report(text,text,date,text,text,text,integer,integer)
  from public,anon,authenticated;
grant execute on function public.bbm_report(text,text,date,text,text,text,integer,integer) to service_role;

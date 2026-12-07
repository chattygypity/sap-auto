create table public.account_admin_members (
  user_id uuid primary key references auth.users(id) on delete cascade
);

create table public.account_access_events (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  actor_id uuid not null,
  target_id uuid not null,
  before_roles jsonb not null,
  after_roles jsonb not null,
  changed_at timestamptz not null default clock_timestamp()
);

alter table public.account_admin_members enable row level security;
alter table public.account_access_events enable row level security;
revoke all on public.account_admin_members,public.account_access_events from public,anon,authenticated,service_role;

alter table public.odo_members drop constraint odo_members_check;
alter table public.odo_members add constraint odo_members_active_identity
  check (not active or driver_name is not null or admin);

create function public.account_admin_allowed(p_actor uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select from public.account_admin_members a join auth.users u on u.id=a.user_id
    where a.user_id=p_actor and not coalesce(u.is_anonymous,false) and u.email_confirmed_at is not null
      and (u.banned_until is null or u.banned_until<=now()))
$$;

create function public.account_role_state(p_source text,p_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'iw29Role',(select i.role from public.iw29_members i where i.user_id=p_id),
    'odometerActive',coalesce(o.active,false),
    'odometerAdmin',coalesce(o.admin,false),
    'driverName',o.driver_name,
    'dataAdmin',exists(select from public.admin_data_members d where d.source=p_source and d.user_id=p_id),
    'accountAdmin',exists(select from public.account_admin_members a where a.user_id=p_id))
  from (values (p_id)) target(id)
  left join public.odo_members o on o.source=p_source and o.user_id=target.id
$$;

create function public.account_admin_directory(p_source text,p_actor uuid,p_search text,p_offset integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.account_admin_allowed(p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Akun diperlukan.';
  end if;
  if p_offset is null or p_offset<0 or length(coalesce(p_search,''))>254 then
    raise sqlstate 'PT400' using message='Pencarian akun tidak valid.';
  end if;
  return (
    with page as (
      select u.id,u.email,u.email_confirmed_at is not null as confirmed,u.invited_at is not null as invited
      from auth.users u where u.email is not null and u.email<>''
        and not coalesce(u.is_anonymous,false)
        and strpos(lower(u.email),lower(trim(coalesce(p_search,''))))>0
      order by lower(u.email),u.id limit 21 offset p_offset
    ), drivers as (
      select distinct d.item->>'name' as name
      from public.bbm_sheet_current c join public.bbm_sheet_sync s on s.id=c.sync_id
      cross join jsonb_array_elements(s.catalog->'drivers') d(item)
      where c.source=p_source and nullif(trim(d.item->>'name'),'') is not null
    )
    select jsonb_build_object(
      'rows',coalesce((select jsonb_agg(to_jsonb(u) ||
        jsonb_build_object('roles',public.account_role_state(p_source,u.id)) order by lower(u.email),u.id)
        from (select * from page order by lower(email),id limit 20) u),'[]'::jsonb),
      'more',(select count(*)>20 from page),
      'drivers',coalesce((select jsonb_agg(name order by lower(name),name) from drivers),'[]'::jsonb)
    )
  );
end;
$$;

create function public.account_admin_save(
  p_source text,p_actor uuid,p_id uuid,p_roles jsonb,p_expected jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  before_roles jsonb;
  after_roles jsonb;
  role_iw29 text := nullif(p_roles->>'iw29Role','');
  driver text := nullif(trim(p_roles->>'driverName'),'');
  odo_active boolean;
  odo_admin boolean;
  data_admin boolean;
  account_admin boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('account-admin',0));
  if not public.account_admin_allowed(p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Akun diperlukan.';
  end if;
  if not exists(select from auth.users where id=p_id and nullif(email,'') is not null and not coalesce(is_anonymous,false)) then
    raise sqlstate 'PT404' using message='Akun tidak ditemukan.';
  end if;
  if jsonb_typeof(p_roles) is distinct from 'object' or jsonb_typeof(p_expected) is distinct from 'object'
    or (role_iw29 is not null and role_iw29 not in ('operator','reviewer'))
    or length(driver)>160
    or jsonb_typeof(p_roles->'odometerActive') is distinct from 'boolean'
    or jsonb_typeof(p_roles->'odometerAdmin') is distinct from 'boolean'
    or jsonb_typeof(p_roles->'dataAdmin') is distinct from 'boolean'
    or jsonb_typeof(p_roles->'accountAdmin') is distinct from 'boolean' then
    raise sqlstate 'PT400' using message='Konfigurasi peran akun tidak valid.';
  end if;
  before_roles := public.account_role_state(p_source,p_id);
  if before_roles is distinct from p_expected then
    raise sqlstate 'PT409' using message='Peran sudah berubah. Muat ulang akun sebelum menyimpan.';
  end if;

  odo_active := (p_roles->>'odometerActive')::boolean;
  odo_admin := (p_roles->>'odometerAdmin')::boolean;
  data_admin := (p_roles->>'dataAdmin')::boolean;
  account_admin := (p_roles->>'accountAdmin')::boolean;
  if not account_admin and (before_roles->>'accountAdmin')::boolean
    and not exists(select from public.account_admin_members a
      where a.user_id<>p_id and public.account_admin_allowed(a.user_id)) then
    raise sqlstate 'PT409' using message='Harus ada minimal satu Admin Akun aktif.';
  end if;
  if odo_active and driver is null and not odo_admin then
    raise sqlstate 'PT400' using message='Pilih pengemudi atau peran Admin Sarana BBM untuk mengaktifkan Odometer.';
  end if;
  if driver is not null and (
    driver is distinct from before_roles->>'driverName' or
    (odo_active and not (before_roles->>'odometerActive')::boolean)
  ) and not exists(
    select from public.bbm_sheet_current c join public.bbm_sheet_sync s on s.id=c.sync_id
    cross join jsonb_array_elements(s.catalog->'drivers') d(item)
    where c.source=p_source and d.item->>'name'=driver
  ) then
    raise sqlstate 'PT400' using message='Pengemudi tidak ditemukan pada master BBM aktif.';
  end if;

  if role_iw29 is not null then
    insert into public.iw29_members(user_id,role) values (p_id,role_iw29)
      on conflict(user_id) do update set role=excluded.role;
  else
    delete from public.iw29_members where user_id=p_id;
  end if;
  if odo_active or odo_admin or driver is not null
      or exists(select from public.odo_members where source=p_source and user_id=p_id) then
    insert into public.odo_members(source,user_id,driver_name,admin,active)
      values (p_source,p_id,driver,odo_admin,odo_active)
      on conflict(source,user_id) do update
        set driver_name=excluded.driver_name,admin=excluded.admin,active=excluded.active;
  end if;
  if data_admin then
    insert into public.admin_data_members(source,user_id) values (p_source,p_id) on conflict do nothing;
  else
    delete from public.admin_data_members where source=p_source and user_id=p_id;
  end if;
  if account_admin then
    insert into public.account_admin_members(user_id) values (p_id) on conflict do nothing;
  else
    delete from public.account_admin_members where user_id=p_id;
  end if;
  after_roles := public.account_role_state(p_source,p_id);
  if before_roles is distinct from after_roles then
    insert into public.account_access_events(source,actor_id,target_id,before_roles,after_roles)
      values (p_source,p_actor,p_id,before_roles,after_roles);
  end if;
  return after_roles;
exception when unique_violation then
  raise sqlstate 'PT409' using message='Pengemudi ini sudah ditautkan ke akun Odometer aktif.';
end;
$$;

revoke all on function public.account_role_state(text,uuid) from public,anon,authenticated,service_role;
revoke all on function public.account_admin_allowed(uuid),public.account_admin_directory(text,uuid,text,integer),
  public.account_admin_save(text,uuid,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.account_admin_allowed(uuid),public.account_admin_directory(text,uuid,text,integer),
  public.account_admin_save(text,uuid,uuid,jsonb,jsonb) to service_role;

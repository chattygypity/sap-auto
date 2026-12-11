create table public.rkap_members (
  source text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('reader','planner','approver')),
  primary key (source,user_id)
);

create table public.rkap_units (
  source text not null,
  code text not null,
  label text not null,
  cost_center text,
  active boolean not null default true,
  primary key (source,code),
  unique (source,cost_center)
);

create table public.rkap_unit_aliases (
  source text not null,
  unit_code text not null,
  actual_department text not null,
  actual_unit text not null default '',
  valid_from date not null,
  valid_until date,
  primary key (source,actual_department,actual_unit,valid_from),
  foreign key (source,unit_code) references public.rkap_units(source,code),
  check (valid_until is null or valid_until > valid_from)
);

insert into public.rkap_units (source,code,label,cost_center)
select 'iw29',code,label,case when code ~ '^[0-9]+$' then code end
from (values
  ('4106000000','Dekom'),
  ('4101000000','Direktur Utama'),
  ('4102000000','Direktur Operasi'),
  ('4105000000','Direktur Keuangan'),
  ('4102100000','Dept. Tambang & Pembangkit'),
  ('4102300000','Dept. Produksi'),
  ('4102400000','Dept. Pemeliharaan'),
  ('4102700000','Dept. Perenc. & Pengendali Produksi'),
  ('4105100000','Dept. Keuangan'),
  ('4105300000','Dept. SDM & GRC'),
  ('4101100000','Dept. Internal Audit'),
  ('4101200000','Dept. Komunikasi, Hukum & Sarum'),
  ('4101300000','Dept. Pemasaran'),
  ('PENUGASAN_SI','Penugasan SI'),
  ('BU_NON_SEMEN','BU Non Semen')
) as seed(code,label);

insert into public.rkap_unit_aliases (source,unit_code,actual_department,valid_from)
select source,code,label,date '2027-01-01' from public.rkap_units where source='iw29';

create table public.rkap_versions (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  year integer not null check (year between 2000 and 2099),
  version integer not null,
  state text not null default 'draft' check (state in ('draft','submitted','published','archived')),
  parent_id uuid references public.rkap_versions(id),
  base_id uuid references public.rkap_versions(id),
  catalog jsonb not null,
  admin_pct numeric check (admin_pct between 0 and 1 and scale(admin_pct) <= 6),
  revision integer not null default 1,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  published_by uuid,
  unique(source,year,version)
);
create unique index rkap_one_published on public.rkap_versions(source,year) where state='published';

create table public.rkap_plan_lines (
  version_id uuid not null references public.rkap_versions(id),
  month integer not null check (month between 1 and 12),
  unit_code text not null,
  fuel text not null check (fuel in ('PERTAMAX','DEXLITE')),
  liters numeric check (liters between 0 and 100000000 and scale(liters) <= 9),
  rate integer check (rate between 0 and 10000000),
  rupiah numeric generated always as (liters * rate) stored,
  source_row integer,
  primary key (version_id,month,unit_code,fuel),
  check (liters is null or liters=0 or rate is null or rate>0)
);

create table public.rkap_uploads (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references public.rkap_versions(id),
  actor uuid not null,
  revision integer not null,
  file_name text not null,
  byte_size integer not null check (byte_size between 1 and 2097152),
  created_at timestamptz not null default now()
);

create table public.rkap_imports (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references public.rkap_versions(id),
  upload_id uuid not null unique references public.rkap_uploads(id),
  revision integer not null,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  admin_pct numeric,
  lines jsonb not null,
  errors jsonb not null,
  valid_count integer not null check (valid_count >= 0),
  applied_revision integer,
  created_at timestamptz not null default now(),
  unique (version_id,revision,digest)
);

create table public.rkap_events (
  id bigint generated always as identity primary key,
  version_id uuid not null references public.rkap_versions(id),
  actor uuid not null,
  action text not null,
  revision integer not null,
  detail jsonb not null default '{}',
  occurred_at timestamptz not null default now()
);
create index rkap_events_version on public.rkap_events(version_id,id desc);

alter table public.rkap_members enable row level security;
alter table public.rkap_units enable row level security;
alter table public.rkap_unit_aliases enable row level security;
alter table public.rkap_versions enable row level security;
alter table public.rkap_plan_lines enable row level security;
alter table public.rkap_uploads enable row level security;
alter table public.rkap_imports enable row level security;
alter table public.rkap_events enable row level security;

revoke all on public.rkap_members,public.rkap_units,public.rkap_unit_aliases,public.rkap_versions,
  public.rkap_plan_lines,public.rkap_uploads,public.rkap_imports,public.rkap_events
  from public,anon,authenticated,service_role;
grant select on public.rkap_members,public.rkap_units,public.rkap_unit_aliases,
  public.rkap_versions,public.rkap_plan_lines,public.rkap_uploads,public.rkap_imports,public.rkap_events to service_role;
grant insert,update on public.rkap_versions,public.rkap_imports to service_role;
grant insert on public.rkap_uploads,public.rkap_events to service_role;
grant usage on sequence public.rkap_events_id_seq to service_role;
grant insert,update on public.rkap_plan_lines to service_role;

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('rkap-private','rkap-private',false,2097152,
  array['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

create function public.rkap_catalog(p_source text) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('code',code,'label',label,'cost_center',cost_center)
    order by code),'[]'::jsonb)
  from public.rkap_units where source=p_source and active
$$;

create function public.rkap_lines(p_version uuid) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('month',month,'unit_code',unit_code,'fuel',fuel,
    'liters',liters,'rate',rate,'source_row',source_row) order by month,unit_code,fuel),'[]'::jsonb)
  from public.rkap_plan_lines where version_id=p_version
$$;

create function public.rkap_check_plan(p_catalog jsonb,p_admin numeric,p_lines jsonb,p_complete boolean)
returns void language plpgsql set search_path='' as $$
begin
  if p_admin is not null and (p_admin not between 0 and 1 or scale(p_admin)>6)
    or p_complete and p_admin is null then
    raise sqlstate 'PT400' using message='Persentase biaya admin belum valid.';
  end if;
  if jsonb_array_length(p_catalog)=0 or jsonb_typeof(p_lines) is distinct from 'array'
    or jsonb_array_length(p_lines)<>jsonb_array_length(p_catalog)*24 then
    raise sqlstate 'PT400' using message='Anggaran harus mencakup seluruh unit, bulan dan jenis BBM.';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_lines) as l(month int,unit_code text,fuel text,liters numeric,rate numeric)
    where month is null or month not between 1 and 12 or fuel is null or fuel not in ('PERTAMAX','DEXLITE')
      or unit_code is null or not exists (select 1 from jsonb_array_elements(p_catalog) u where u->>'code'=unit_code)
      or liters not between 0 and 100000000 or scale(liters)>9
      or rate not between 0 and 10000000 or trunc(rate)<>rate
      or (liters>0 and rate=0) or (p_complete and (liters is null or rate is null))
  ) or exists (
    select 1 from jsonb_to_recordset(p_lines) as l(month int,unit_code text,fuel text)
    group by month,unit_code,fuel having count(*)>1
  ) then
    raise sqlstate 'PT400' using message='Periksa unit, bulan, jenis BBM, liter, tarif dan baris duplikat.';
  end if;
end
$$;

create function public.rkap_workflow(p_source text,p_actor uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  access_role text;
  v public.rkap_versions%rowtype;
  base public.rkap_versions%rowtype;
  up public.rkap_uploads%rowtype;
  imp public.rkap_imports%rowtype;
  current_master jsonb;
  plan jsonb;
  fee numeric;
  req_year integer := (p_input->>'year')::integer;
  version_key uuid := (p_input->>'id')::uuid;
  rev integer := (p_input->>'revision')::integer;
  reason text := nullif(btrim(p_input->>'reason'),'');
  current_id uuid;
  event_detail jsonb := '{}';
begin
  select role into access_role from public.rkap_members where source=p_source and user_id=p_actor;
  if p_action='access' then return jsonb_build_object('role',access_role); end if;
  if access_role is null then raise sqlstate 'PT403' using message='Akun ini belum diberi akses RKAP BBM.'; end if;
  if p_action='list' then
    return jsonb_build_object('role',access_role,'catalog',public.rkap_catalog(p_source),
      'versions',coalesce((select jsonb_agg(to_jsonb(d)-'catalog' order by version desc)
        from public.rkap_versions d where source=p_source and year=req_year
        and (access_role<>'reader' or state in ('published','archived'))),'[]'::jsonb));
  end if;
  if p_action='create' then
    if access_role<>'planner' then raise sqlstate 'PT403' using message='Akses perencana RKAP diperlukan.'; end if;
    if req_year is null or req_year not between 2000 and 2099 then
      raise sqlstate 'PT400' using message='Tahun RKAP tidak valid.';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('rkap:'||p_source||':'||req_year,0));
    current_master := public.rkap_catalog(p_source);
    if jsonb_array_length(current_master)=0 then raise sqlstate 'PT409' using message='Master unit RKAP belum tersedia.'; end if;
    select id into current_id from public.rkap_versions where source=p_source and year=req_year and state='published';
    if version_key is not null then
      select * into base from public.rkap_versions where source=p_source and id=version_key
        and state in ('published','archived');
      if not found then raise sqlstate 'PT404' using message='Versi asal RKAP tidak ditemukan.'; end if;
    end if;
    insert into public.rkap_versions(source,year,version,parent_id,base_id,catalog,admin_pct,created_by)
    values(p_source,req_year,(select coalesce(max(version),0)+1 from public.rkap_versions
      where source=p_source and year=req_year),base.id,current_id,current_master,base.admin_pct,p_actor) returning * into v;
    insert into public.rkap_plan_lines(version_id,month,unit_code,fuel,liters,rate)
    select v.id,m,u->>'code',f,b.liters,b.rate
    from generate_series(1,12) m cross join jsonb_array_elements(current_master) u
    cross join (values ('PERTAMAX'),('DEXLITE')) fuels(f)
    left join public.rkap_plan_lines b on b.version_id=base.id and b.month=m and b.unit_code=u->>'code' and b.fuel=f;
    insert into public.rkap_events(version_id,actor,action,revision,detail)
    values(v.id,p_actor,p_action,v.revision,jsonb_build_object('parent',base.id));
    return to_jsonb(v);
  end if;
  if p_action in ('view','event') then
    select * into v from public.rkap_versions where source=p_source and id=version_key
      and (access_role<>'reader' or state in ('published','archived')) for share;
    if not found then raise sqlstate 'PT404' using message='Versi RKAP tidak ditemukan.'; end if;
    if p_action='event' then
      select detail into event_detail from public.rkap_events
      where version_id=v.id and id=(p_input->>'event')::bigint and action in ('save','apply');
      if not found then raise sqlstate 'PT404' using message='Rincian perubahan tidak ditemukan.'; end if;
      return event_detail;
    end if;
    return jsonb_build_object('version',to_jsonb(v),'lines',public.rkap_lines(v.id),
      'active',(select jsonb_build_object('version',d.version,'admin_pct',d.admin_pct,'lines',public.rkap_lines(d.id))
        from public.rkap_versions d where d.source=p_source and d.year=v.year and d.state='published' and d.id<>v.id),
      'events',coalesce((select jsonb_agg(to_jsonb(e) order by e.id desc)
        from (select id,action,revision,occurred_at,actor,detail-'lines'-'prior_lines' as detail
          from public.rkap_events where version_id=v.id order by id desc limit 50) e),'[]'::jsonb));
  end if;
  if (p_action in ('publish','return') and access_role<>'approver')
     or (p_action not in ('publish','return') and access_role<>'planner') then
    raise sqlstate 'PT403' using message='Peran RKAP tidak memiliki akses untuk tindakan ini.';
  end if;
  if p_action='publish' then
    select year into req_year from public.rkap_versions where source=p_source and id=version_key;
    if found then perform pg_advisory_xact_lock(hashtextextended('rkap:'||p_source||':'||req_year,0)); end if;
  end if;
  select * into v from public.rkap_versions where source=p_source and id=version_key for update;
  if not found then raise sqlstate 'PT404' using message='Versi RKAP tidak ditemukan.'; end if;

  if p_action in ('upload','upload_info','stage','apply') then
    if p_action='upload' then
      if v.state<>'draft' or rev is distinct from v.revision then
        raise sqlstate 'PT409' using message='Draf telah berubah. Muat kembali versi terbaru.';
      end if;
      insert into public.rkap_uploads(version_id,actor,revision,file_name,byte_size)
      values(v.id,p_actor,v.revision,p_input->>'name',(p_input->>'size')::integer) returning * into up;
      return to_jsonb(up);
    end if;
    if p_action='apply' then
      select * into imp from public.rkap_imports where version_id=v.id and id=(p_input->>'receipt')::uuid;
      if not found then raise sqlstate 'PT404' using message='Pratinjau impor tidak ditemukan.'; end if;
      if imp.applied_revision is not null then
        return jsonb_build_object('receipt',imp.id,'revision',imp.applied_revision,'already',true);
      end if;
      rev := imp.revision;
    else
      select * into up from public.rkap_uploads
      where version_id=v.id and id=(p_input->>'upload')::uuid and actor=p_actor;
      if not found then raise sqlstate 'PT404' using message='Sesi unggah tidak ditemukan.'; end if;
      rev := up.revision;
      if p_action='upload_info' then return to_jsonb(up)||jsonb_build_object('year',v.year,'catalog',v.catalog); end if;
      select * into imp from public.rkap_imports
      where version_id=v.id and digest=p_input->>'digest'
        and (upload_id=up.id or applied_revision=v.revision)
      order by created_at desc limit 1;
      if imp.applied_revision is not null then
        return jsonb_build_object('id',imp.id,'errors',imp.errors,'lines',imp.lines,'admin_pct',imp.admin_pct,
          'count',imp.valid_count,'already',true);
      end if;
    end if;
  end if;
  if rev is distinct from v.revision or
     v.state is distinct from (case when p_action in ('publish','return') then 'submitted' else 'draft' end) then
    raise sqlstate 'PT409' using message='Status atau revisi RKAP telah berubah. Muat ulang versi terbaru.';
  end if;
  if p_action<>'return' and public.rkap_catalog(p_source) is distinct from v.catalog then
    raise sqlstate 'PT409' using message='Master unit berubah. Buat draf dengan master terbaru.';
  end if;

  if p_action='stage' then
    select * into imp from public.rkap_imports
    where version_id=v.id and (upload_id=up.id or (revision=rev and digest=p_input->>'digest'));
    if not found then
      if p_input->'errors'='[]'::jsonb then
        perform public.rkap_check_plan(v.catalog,(p_input->>'admin_pct')::numeric,p_input->'lines',true);
      end if;
      insert into public.rkap_imports(version_id,upload_id,revision,digest,admin_pct,lines,errors,valid_count)
      values(v.id,up.id,rev,p_input->>'digest',(p_input->>'admin_pct')::numeric,p_input->'lines',p_input->'errors',
        (p_input->>'valid_count')::integer)
      returning * into imp;
    end if;
    return jsonb_build_object('id',imp.id,'errors',imp.errors,'lines',imp.lines,'admin_pct',imp.admin_pct,
      'count',imp.valid_count,'already',false);
  end if;

  if p_action in ('save','apply') then
    if p_action='apply' and imp.errors<>'[]'::jsonb then
      raise sqlstate 'PT400' using message='Perbaiki kesalahan sebelum menyimpan impor.';
    end if;
    plan := case when p_action='apply' then imp.lines else p_input->'lines' end;
    fee := case when p_action='apply' then imp.admin_pct else (p_input->>'admin_pct')::numeric end;
    perform public.rkap_check_plan(v.catalog,fee,plan,p_action='apply');
    event_detail := jsonb_build_object('prior_lines',public.rkap_lines(v.id),'prior_admin',v.admin_pct,
      'lines',plan,'admin_pct',fee,'receipt',imp.id);
    update public.rkap_plan_lines as b set liters=l.liters,rate=l.rate,source_row=
      case when p_action='apply' then l.source_row else b.source_row end
    from jsonb_to_recordset(plan) l(month integer,unit_code text,fuel text,liters numeric,rate integer,source_row integer)
    where b.version_id=v.id and b.month=l.month and b.unit_code=l.unit_code and b.fuel=l.fuel;
    update public.rkap_versions set admin_pct=fee,revision=revision+1 where id=v.id returning * into v;
    if p_action='apply' then update public.rkap_imports set applied_revision=v.revision where id=imp.id; end if;
  elsif p_action in ('submit','return','publish') then
    if p_action<>'return' then perform public.rkap_check_plan(v.catalog,v.admin_pct,public.rkap_lines(v.id),true); end if;
    if p_action in ('return','publish') and (reason is null or length(reason)>1000) then
      raise sqlstate 'PT400' using message='Isi alasan keputusan (maksimal 1.000 karakter).';
    end if;
    if p_action='publish' then
      select id into current_id from public.rkap_versions where source=p_source and year=v.year and state='published';
      if current_id is distinct from v.base_id then
        raise sqlstate 'PT409' using message='Pagu aktif telah berubah. Buat revisi dari versi aktif terbaru.';
      end if;
      update public.rkap_versions set state='archived' where id=current_id;
      if current_id is not null then
        insert into public.rkap_events(version_id,actor,action,revision,detail)
        select id,p_actor,'archive',revision,jsonb_build_object('replaced_by',v.id) from public.rkap_versions where id=current_id;
      end if;
    end if;
    update public.rkap_versions set revision=revision+1,
      state=case p_action when 'submit' then 'submitted' when 'return' then 'draft' else 'published' end,
      published_at=case when p_action='publish' then now() end,
      published_by=case when p_action='publish' then p_actor end
    where id=v.id returning * into v;
    event_detail := jsonb_build_object('reason',reason);
  else
    raise sqlstate 'PT400' using message='Tindakan RKAP tidak dikenal.';
  end if;

  insert into public.rkap_events(version_id,actor,action,revision,detail)
  values(v.id,p_actor,p_action,v.revision,event_detail);
  if p_action='apply' then return jsonb_build_object('receipt',imp.id,'revision',v.revision,'already',false); end if;
  return to_jsonb(v);
end
$$;

revoke all on function public.rkap_catalog(text),public.rkap_lines(uuid),
  public.rkap_check_plan(jsonb,numeric,jsonb,boolean),public.rkap_workflow(text,uuid,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.rkap_catalog(text),public.rkap_lines(uuid),
  public.rkap_check_plan(jsonb,numeric,jsonb,boolean),public.rkap_workflow(text,uuid,text,jsonb) to service_role;

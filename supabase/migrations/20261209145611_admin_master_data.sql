-- Master data per sumber untuk Administrasi SAP Auto Web.
create table public.admin_master_sources (
  source text primary key,
  initialized_at timestamptz not null default now()
);

create table public.admin_master_records (
  source text not null references public.admin_master_sources(source),
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('vehicles','drivers','departments','units','costCenters')),
  domain text not null check (domain in ('BBM','IW29')),
  code text not null check (length(code) between 1 and 60),
  name text not null check (length(name) between 1 and 160),
  detail text not null default '' check (length(detail) <= 160),
  parent_id uuid,
  active boolean not null default true,
  revision integer not null default 1,
  inherited boolean not null default false,
  primary key (source,id),
  foreign key (source,parent_id) references public.admin_master_records(source,id) deferrable initially deferred,
  check ((kind not in ('units','costCenters') or parent_id is not null)
    and (kind<>'departments' or parent_id is null)),
  check ((kind <> 'costCenters' or (domain='IW29' and code ~ '^[0-9]+$'))
    and (kind not in ('vehicles','drivers') or domain='BBM'))
);

create unique index admin_master_code_unique on public.admin_master_records (source,kind,domain,lower(code));
create unique index admin_master_cost_lookup_unique on public.admin_master_records
  (source,public.iw29_cost_center_code(code)) where kind='costCenters';
create unique index admin_master_name_unique on public.admin_master_records
  (source,kind,domain,lower(name)) where kind in ('drivers','units','departments');
create unique index admin_master_plate_unique on public.admin_master_records
  (source,upper(regexp_replace(name,'[[:space:]]+','','g'))) where kind='vehicles';
create index admin_master_parent_idx on public.admin_master_records (source,parent_id);

create table public.admin_master_batches (
  source text not null references public.admin_master_sources(source),
  id uuid not null,
  actor uuid not null references auth.users(id),
  applied_at timestamptz not null default now(),
  payload jsonb not null,
  result jsonb not null,
  primary key (source,id)
);

create table public.admin_master_events (
  source text not null,
  batch_id uuid not null,
  event_position integer not null,
  record_id uuid not null,
  previous jsonb,
  changed jsonb,
  primary key (source,batch_id,event_position),
  foreign key (source,batch_id) references public.admin_master_batches(source,id)
);
create index admin_master_events_record_idx on public.admin_master_events(source,record_id);

alter table public.admin_master_sources enable row level security;
alter table public.admin_master_records enable row level security;
alter table public.admin_master_batches enable row level security;
alter table public.admin_master_events enable row level security;
revoke all on public.admin_master_sources,public.admin_master_records,public.admin_master_batches,
  public.admin_master_events from public,anon,authenticated,service_role;
grant select,insert,update,delete on public.admin_master_sources,public.admin_master_records,
  public.admin_master_batches,public.admin_master_events to service_role;

create function public.admin_master_authorize(p_source text,p_actor uuid)
returns void language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists (select 1 from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Administrasi Master Data diperlukan.';
  end if;
end
$$;

create function public.admin_master_seed(p_source text)
returns void language plpgsql security invoker set search_path='' as $$
declare
  catalog jsonb;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('master:'||p_source,0));
  select s.catalog into catalog from public.bbm_sheet_current c
    join public.bbm_sheet_sync s on s.id=c.sync_id and s.source=c.source where c.source=p_source;
  if not found then
    raise sqlstate 'PT409' using message='Aktifkan snapshot BBM sebelum menyiapkan master.';
  end if;
  insert into public.admin_master_sources(source) values(p_source) on conflict do nothing;
  if not found then return; end if;

  with departments as (
    select 'BBM' as domain, btrim(item->>'dept') as name from jsonb_array_elements(catalog->'units') item
    union all
    select 'IW29', coalesce(btrim(dept),'Belum dipetakan') from public.iw29_cost_centers
  ), seeds as (
    select domain, min(name) as name from departments group by domain,lower(name)
  )
  insert into public.admin_master_records(source,kind,domain,code,name,inherited)
    select p_source,'departments',domain,
      'DEP-'||row_number() over(partition by domain order by name),name,true from seeds;

  with units as (
    select 'BBM' as domain, btrim(item->>'unit') as name, btrim(item->>'dept') as dept
      from jsonb_array_elements(catalog->'units') item
    union all
    select 'IW29',btrim(unit),coalesce(btrim(dept),'Belum dipetakan') from public.iw29_cost_centers
  ), seeds as (
    select domain,min(name) as name,min(dept) as dept from units group by domain,lower(name)
  )
  insert into public.admin_master_records(source,kind,domain,code,name,parent_id,inherited)
    select p_source,'units',s.domain,'UNIT-'||row_number() over(partition by s.domain order by s.name),
      s.name,d.id,true from seeds s
      join public.admin_master_records d on d.source=p_source and d.kind='departments'
        and d.domain=s.domain and lower(d.name)=lower(s.dept);

  insert into public.admin_master_records(source,kind,domain,code,name,parent_id,inherited)
    select p_source,'costCenters','IW29',m.cost_center,m.cost_center,u.id,true
      from public.iw29_cost_centers m join public.admin_master_records u on
      u.source=p_source and u.kind='units' and u.domain='IW29' and lower(u.name)=lower(btrim(m.unit));

  insert into public.admin_master_records(source,kind,domain,code,name,detail,inherited)
    select p_source,'vehicles','BBM',item->>'key',item->>'plate',coalesce(item->>'type',''),true
    from jsonb_array_elements(catalog->'vehicles') item;

  insert into public.admin_master_records(source,kind,domain,code,name,inherited)
    select p_source,'drivers','BBM','DRV-'||row_number() over(order by item->>'name'),item->>'name',true
    from jsonb_array_elements(catalog->'drivers') item;
end
$$;

create function public.master_cost_centers(p_source text)
returns setof public.iw29_cost_centers language sql stable security invoker set search_path='' as $$
  select m.cost_center,m.unit,m.dept from public.iw29_cost_centers m
    where not exists (select 1 from public.admin_master_sources where source=p_source)
  union all
  select public.iw29_cost_center_code(c.code),u.name,
    case when d.name='Belum dipetakan' then null else d.name end
    from public.admin_master_records c
    join public.admin_master_records u on u.source=c.source and u.id=c.parent_id and u.active
    join public.admin_master_records d on d.source=u.source and d.id=u.parent_id and d.active
    where c.source=p_source and c.kind='costCenters' and c.active
$$;

create view public.bbm_master_sheet_sync with (security_invoker=true) as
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
  from public.bbm_sheet_sync s left join public.admin_master_sources ms on ms.source=s.source;

revoke all on public.bbm_master_sheet_sync from public,anon,authenticated;
grant select on public.bbm_master_sheet_sync to service_role;

create function public.admin_master_list(p_source text,p_actor uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
begin
  perform public.admin_master_authorize(p_source,p_actor);
  return jsonb_build_object(
    'initialized',exists(select 1 from public.admin_master_sources where source=p_source),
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

revoke all on function public.admin_master_authorize(text,uuid),public.admin_master_seed(text),
  public.master_cost_centers(text),public.admin_master_list(text,uuid) from public,anon,authenticated;
grant execute on function public.admin_master_authorize(text,uuid),public.admin_master_seed(text),
  public.master_cost_centers(text),public.admin_master_list(text,uuid) to service_role;

create function public.admin_master_record_change(p_source text,p_change jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  previous public.admin_master_records%rowtype;
  changed public.admin_master_records%rowtype;
  action text := p_change->>'action';
  record_kind text := p_change->>'kind';
  record_domain text := p_change->>'domain';
  record_code text := btrim(p_change->>'code');
  record_name text := regexp_replace(btrim(p_change->>'name'),'[[:space:]]+',' ','g');
  record_detail text := coalesce(btrim(p_change->>'detail'),'');
  parent_code text := nullif(btrim(p_change->>'parentCode'),'');
  resolved_parent uuid;
  referenced boolean := false;
begin
  if action not in ('add','edit','archive','restore','delete') or action is null
    or record_kind not in ('departments','units','vehicles','drivers','costCenters') or record_kind is null
    or record_domain not in ('BBM','IW29') or record_domain is null then
    raise sqlstate 'PT400' using message='Tindakan, jenis, atau cakupan master tidak valid.';
  end if;
  if action<>'add' then
    select * into previous from public.admin_master_records
    where source=p_source and id=(p_change->>'id')::uuid
      and kind=record_kind and domain=record_domain;
    if not found then raise sqlstate 'PT404' using message='Entri master tidak ditemukan.'; end if;
    if previous.revision is distinct from (p_change->>'revision')::integer then
      raise sqlstate 'PT409' using message='Versi sudah berubah. Muat data atau ekspor Excel terbaru.';
    end if;
  end if;

  if action in ('add','edit') then
    if record_code is null or length(record_code) not between 1 and 60
      or record_name is null or length(record_name) not between 1 and 160
      or length(record_detail)>160 or (record_kind='costCenters' and record_code !~ '^[0-9]+$') then
      raise sqlstate 'PT400' using message='Kode atau nama belum benar. Cost center harus berupa digit.';
    end if;
    if record_kind='vehicles' then record_code := upper(regexp_replace(record_code,'[[:space:]]+','','g')); end if;
    if action='edit' and record_code<>previous.code then
      raise sqlstate 'PT400' using message='Kode identitas entri lama harus dipertahankan.';
    end if;

    if record_kind in ('units','costCenters') or (record_kind in ('vehicles','drivers') and parent_code is not null) then
      select id into resolved_parent from public.admin_master_records
        where source=p_source and domain=record_domain and lower(code)=lower(parent_code)
        and kind=case when record_kind='units' then 'departments' else 'units' end;
      if not found then raise sqlstate 'PT400' using message='Kode induk tidak ditemukan pada cakupan ini.'; end if;
    elsif parent_code is not null then
      raise sqlstate 'PT400' using message='Jenis data ini tidak memakai kolom induk.';
    end if;
    if action='edit' and (previous.name,previous.detail,previous.parent_id)
      is not distinct from (record_name,record_detail,resolved_parent) then
      return jsonb_build_object('status','same');
    end if;
  end if;

  if action='archive' and not previous.active or action='restore' and previous.active then
    return jsonb_build_object('status','same');
  end if;

  if record_kind='vehicles' and (action in ('archive','delete') or (action='edit' and previous.name<>record_name)) then
    select exists(select from public.odo_trips where source=p_source and vehicle_id=previous.code
      and (action='delete' or status in ('WAITING','ACTIVE','REVIEW')))
      or exists(select from public.odo_assignments where source=p_source and vehicle_id=previous.code
        and (action='delete' or status='PENDING' or (status='APPROVED' and expires_at>now()))) into referenced;
    if referenced then
      raise sqlstate 'PT409' using message='Kendaraan masih terkait penugasan atau perjalanan.';
    end if;
  end if;

  if record_kind='drivers' and (action in ('archive','delete') or (action='edit' and previous.name<>record_name))
    and exists(select from public.odo_members where source=p_source and lower(driver_name)=lower(previous.name)
      and (active or action='delete')) then
    raise sqlstate 'PT409' using message='Driver terhubung ke akun odometer. Periksa penugasan dan akses melalui Admin Akun.';
  end if;

  if action='delete' then
    if previous.active or previous.inherited or exists(select from public.admin_master_records
      where source=p_source and parent_id=previous.id) then
      raise sqlstate 'PT409' using message='Hapus permanen berlaku untuk entri baru yang sudah diarsipkan dan bebas dependensi.';
    end if;
    if (record_kind='costCenters' and exists(select from public.iw29_snapshots s where s.source=p_source
      and public.iw29_cost_center_code(s.data->>'costCenter')=public.iw29_cost_center_code(previous.code)))
      or exists(select from public.bbm_sheet_current c join public.bbm_sheet_rows b on b.sync_id=c.sync_id
        where c.source=p_source and (
          (record_kind='units' and lower(b.unit)=lower(previous.name))
          or (record_kind='departments' and lower(b.dept)=lower(previous.name))
          or (record_kind='vehicles' and upper(regexp_replace(b.plate,'[[:space:]]+','','g'))
            =upper(regexp_replace(previous.name,'[[:space:]]+','','g')))))
      or exists(select from public.bbm_realizations b where b.source=p_source and (
      (record_kind='units' and lower(b.unit)=lower(previous.name))
      or (record_kind='departments' and lower(b.dept)=lower(previous.name))
      or (record_kind='drivers' and lower(b.driver)=lower(previous.name))
      or (record_kind='vehicles' and upper(regexp_replace(b.plate,'[[:space:]]+','','g'))
        =upper(regexp_replace(previous.name,'[[:space:]]+','','g')))
    )) or exists(select from public.admin_master_events e where e.source=p_source and e.record_id=previous.id
      and e.previous->>'name' is distinct from previous.name and e.previous is not null) then
      raise sqlstate 'PT409' using message='Entri memiliki jejak pemakaian atau pernah berganti nama. Pertahankan di arsip.';
    end if;
    delete from public.admin_master_records where source=p_source and id=previous.id;
  elsif action='add' then
    insert into public.admin_master_records(source,kind,domain,code,name,detail,parent_id)
      values(p_source,record_kind,record_domain,record_code,record_name,record_detail,resolved_parent) returning * into changed;
  else
    update public.admin_master_records r set
      name=case when action='edit' then record_name else r.name end,
      detail=case when action='edit' then record_detail else r.detail end,
      parent_id=case when action='edit' then resolved_parent else r.parent_id end,
      active=case action when 'archive' then false when 'restore' then true else r.active end,
      revision=r.revision+1 where r.source=p_source and r.id=previous.id returning * into changed;
  end if;
  return jsonb_build_object('status',action,'id',coalesce(changed.id,previous.id),
    'before',case when previous.id is not null then to_jsonb(previous)||jsonb_build_object('parent_code',
      (select code from public.admin_master_records where source=p_source and id=previous.parent_id)) end,
    'after',case when changed.id is not null then to_jsonb(changed)||jsonb_build_object('parent_code',
      (select code from public.admin_master_records where source=p_source and id=changed.parent_id)) end);
end
$$;

create function public.admin_master_batch(p_source text,p_actor uuid,p_request uuid,p_changes jsonb,p_apply boolean)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  prior public.admin_master_batches%rowtype;
  entry record;
  changed jsonb;
  response jsonb;
  row_results jsonb := '[]'::jsonb;
  counts jsonb;
  problem text;
  error_count integer := 0;
begin
  perform public.admin_master_authorize(p_source,p_actor);
  if not exists(select from public.admin_master_sources where source=p_source) then
    raise sqlstate 'PT409' using message='Siapkan master dari snapshot sebelum mengubah data.';
  end if;
  if jsonb_typeof(p_changes) is distinct from 'array' or p_request is null or p_apply is null then
    raise sqlstate 'PT400' using message='Batch master tidak valid.';
  end if;
  if jsonb_array_length(p_changes) not between 1 and 1500 then
    raise sqlstate 'PT400' using message='Batch harus memuat 1 sampai 1.500 baris.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('odo:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:'||p_source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('master:'||p_source,0));

  select * into prior from public.admin_master_batches where source=p_source and id=p_request;
  if found then
    if prior.actor<>p_actor or prior.payload<>p_changes then
      raise sqlstate 'PT409' using message='ID batch sudah dipakai untuk permintaan lain.';
    end if;
    return prior.result||jsonb_build_object('alreadyApplied',true);
  end if;

  begin
    if p_apply then
      insert into public.admin_master_batches(source,id,actor,payload,result)
        values(p_source,p_request,p_actor,p_changes,'{}'::jsonb);
    end if;
    for entry in
      select x.item,x.position,count(*) over(partition by coalesce(nullif(x.item->>'id',''),
        (x.item->>'kind')||'/'||(x.item->>'domain')||'/'||lower(x.item->>'code'))) as duplicates
      from jsonb_array_elements(p_changes) with ordinality as x(item,position)
      order by case x.item->>'kind' when 'departments' then 1 when 'units' then 2 else 3 end,x.position
    loop
      begin
        if entry.duplicates>1 then
          raise sqlstate 'PT400' using message='Entri yang sama muncul lebih dari sekali dalam batch.';
        end if;
        changed := public.admin_master_record_change(p_source,entry.item);
        if p_apply and changed->>'status'<>'same' then
          insert into public.admin_master_events(source,batch_id,event_position,record_id,previous,changed)
            values(p_source,p_request,entry.position,(changed->>'id')::uuid,
              nullif(changed->'before','null'::jsonb),nullif(changed->'after','null'::jsonb));
        end if;
      exception
        when unique_violation then
          changed := jsonb_build_object('status','error','message','Kode, nama atau pelat bertabrakan dengan entri lain.');
          error_count := error_count+1;
        when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
          changed := jsonb_build_object('status','error','message','Nilai kolom atau format identitas tidak valid.');
          error_count := error_count+1;
        when sqlstate 'PT400' or sqlstate 'PT404' or sqlstate 'PT409' then
          changed := jsonb_build_object('status','error','message',SQLERRM);
          error_count := error_count+1;
      end;
      row_results := row_results||jsonb_build_array(changed||jsonb_build_object(
        'position',entry.position,'row',entry.item->'row','kind',entry.item->'kind','code',entry.item->'code'));
    end loop;

    select c.code||' · '||p.code into problem
      from public.admin_master_records c join public.admin_master_records p on p.source=c.source and p.id=c.parent_id
      where c.source=p_source and c.active and not p.active order by c.code limit 1;
    if found then
      error_count := error_count+1;
      row_results := row_results||jsonb_build_array(jsonb_build_object('status','error',
        'message','Pindahkan atau arsipkan data turunan sebelum mengarsipkan induk ('||problem||').'));
    end if;

    select coalesce(jsonb_object_agg(status,n),'{}'::jsonb) into counts
      from (select item->>'status' status,count(*) n from jsonb_array_elements(row_results) item group by 1) sums;
    response := jsonb_build_object('applied',p_apply and error_count=0,'errors',error_count,
      'counts',counts,'rows',row_results);
    if not p_apply or error_count<>0 then raise sqlstate 'MST01'; end if;
    update public.admin_master_batches set result=response where source=p_source and id=p_request;
  exception when sqlstate 'MST01' then
    null;
  end;
  return response;
end
$$;

create function public.admin_master_history(p_source text,p_actor uuid,p_record uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
begin
  perform public.admin_master_authorize(p_source,p_actor);
  return coalesce((select jsonb_agg(to_jsonb(h) order by h.applied_at desc) from (
    select b.id as batch_id,b.actor,b.applied_at,e.previous,e.changed
    from public.admin_master_events e join public.admin_master_batches b on b.source=e.source and b.id=e.batch_id
    where e.source=p_source and e.record_id=p_record order by b.applied_at desc limit 25
  ) h),'[]'::jsonb);
end
$$;

revoke all on function public.admin_master_record_change(text,jsonb),
  public.admin_master_batch(text,uuid,uuid,jsonb,boolean),public.admin_master_history(text,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.admin_master_record_change(text,jsonb),
  public.admin_master_batch(text,uuid,uuid,jsonb,boolean),public.admin_master_history(text,uuid,uuid)
  to service_role;

-- Ganti hanya lookup katalog aktif. Snapshot sumber dan data transaksi tetap dipakai untuk histori.
do $$
declare
  signature text;
  definition text;
  updated text;
begin
  foreach signature in array array[
    'public.account_admin_directory(text,uuid,text,integer)',
    'public.account_admin_save(text,uuid,uuid,jsonb,jsonb)',
    'public.bbm_odometer_trips(text,uuid,text,text,date)',
    'public.bbm_post(text,uuid,text,jsonb)',
    'public.bbm_record_iw29(text,uuid,uuid,jsonb)',
    'public.odo_vehicles(text)',
    'public.bbm_request_state(text,uuid,text)'
  ] loop
    definition := pg_get_functiondef(signature::regprocedure);
    updated := replace(definition,'public.bbm_sheet_sync s','public.bbm_master_sheet_sync s');
    updated := replace(updated,'from public.iw29_cost_centers','from public.master_cost_centers(p_source)');
    updated := replace(updated,'join public.iw29_cost_centers','join public.master_cost_centers(p_source)');
    if definition=updated then raise exception 'Lookup master tidak ditemukan pada %',signature; end if;
    execute updated;
  end loop;
end
$$;

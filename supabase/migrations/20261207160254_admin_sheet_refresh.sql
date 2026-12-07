create table public.bbm_sheet_admin_drafts (
  id uuid primary key references public.bbm_sheet_sync(id),
  actor_id uuid not null,
  expected_totals jsonb not null check (jsonb_typeof(expected_totals)='object')
);

alter table public.bbm_sheet_admin_drafts enable row level security;
revoke all on public.bbm_sheet_admin_drafts from public,anon,authenticated,service_role;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('bbm-snapshot-private','bbm-snapshot-private',false,10485760,array['application/json']);

create function public.bbm_admin_sheet_import(
  p_source text,p_actor uuid,p_action text,p_id uuid,p_file text,p_current uuid,p_overlap integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  document jsonb;
  incoming public.bbm_sheet_sync%rowtype;
  active public.bbm_sheet_sync%rowtype;
  draft public.bbm_sheet_admin_drafts%rowtype;
  monthly jsonb;
  mismatches boolean;
  conflicts integer;
  blocked text;
begin
  if not exists(select from public.admin_data_members where source=p_source and user_id=p_actor) then
    raise sqlstate 'PT403' using message='Akses Admin Data diperlukan.';
  end if;
  if p_id is null or p_action is null or p_action not in ('stage','inspect','publish') then
    raise sqlstate 'PT400' using message='Aksi salinan Sheets tidak valid.';
  end if;
  if p_action='stage' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm-sheet-draft:'||p_id,0));
  elsif p_action='publish' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:'||p_source,0));
  end if;

  select * into draft from public.bbm_sheet_admin_drafts where id=p_id;
  if not found then
    if p_action<>'stage' then
      raise sqlstate 'PT404' using message='Pratinjau salinan Sheets belum tersedia.';
    end if;
    document := p_file::jsonb;
    if jsonb_typeof(document) is distinct from 'object'
      or not coalesce(document->>'workbook_hash' ~ '^[0-9a-f]{64}$',false)
      or not coalesce(document->>'report_month' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-01$',false)
      or not coalesce(document->>'captured_at' ~ '^.+T.+(Z|[+-][0-9]{2}:[0-9]{2})$',false)
      or (document->>'captured_at')::timestamptz > clock_timestamp()+interval '5 minutes'
      or jsonb_typeof(document->'catalog') is distinct from 'object'
      or jsonb_typeof(document->'rows') is distinct from 'array'
      or jsonb_typeof(document->'totals') is distinct from 'object' then
      raise sqlstate 'PT400' using message='Gunakan file JSON snapshot BBM dari SAP-AUTO Portable.';
    end if;
    if exists(select from (values ('units'),('vehicles'),('drivers'),('rates'),('mapping')) k(name)
        where jsonb_typeof(document->'catalog'->k.name) is distinct from 'array')
      or exists(select from jsonb_array_elements(document->'rows') r
        where jsonb_typeof(r) is distinct from 'array' or jsonb_array_length(r)<>14
          or jsonb_typeof(r->0) is distinct from 'number'
          or not coalesce(r->>2 ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
          or jsonb_typeof(r->9) is distinct from 'number' or jsonb_typeof(r->10) is distinct from 'number')
      or exists(select from jsonb_each(document->'totals') t where
          not (t.key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
          or jsonb_typeof(t.value) is distinct from 'array' or jsonb_array_length(t.value)<>3) then
      raise sqlstate 'PT400' using message='Kolom salinan Sheets atau ringkasan bulanan tidak sesuai.';
    end if;

    insert into public.bbm_sheet_sync(id,source,workbook_hash,captured_at,expected_rows,catalog,report_month)
    values (p_id,p_source,document->>'workbook_hash',(document->>'captured_at')::timestamptz,
      jsonb_array_length(document->'rows'),document->'catalog',(document->>'report_month')::date);
    insert into public.bbm_sheet_rows(sync_id,sheet_row,legacy_id,day,notif,sap_order,unit,dept,
      category,fuel,liters,cost,plate,sap_status,origin)
    select p_id,(r->>0)::integer,r->>1,(r->>2)::date,r->>3,r->>4,r->>5,r->>6,
      r->>7,r->>8,(r->>9)::numeric,(r->>10)::numeric,r->>11,r->>12,r->>13
    from jsonb_array_elements(document->'rows') r;
    insert into public.bbm_sheet_admin_drafts values(p_id,p_actor,document->'totals') returning * into draft;
  end if;

  select * into incoming from public.bbm_sheet_sync where source=p_source and id=p_id;
  if not found or draft.actor_id<>p_actor then
    raise sqlstate 'PT404' using message='Pratinjau salinan Sheets belum tersedia.';
  end if;
  select s.* into active from public.bbm_sheet_current c join public.bbm_sheet_sync s on s.id=c.sync_id
    where c.source=p_source;

  with next_months as (
    select to_char(r.day,'YYYY-MM') period,count(*) as rows,sum(r.liters) liters,sum(r.cost) cost
    from public.bbm_sheet_rows r where r.sync_id=p_id group by 1
  ), file_months as (
    select t.key period,(t.value->>0)::bigint as rows,(t.value->>1)::numeric liters,(t.value->>2)::numeric cost
    from jsonb_each(draft.expected_totals) t
  ), prior_months as (
    select to_char(r.day,'YYYY-MM') period,count(*) as rows,sum(r.liters) liters,sum(r.cost) cost
    from public.bbm_sheet_rows r where r.sync_id=active.id group by 1
  )
  select coalesce((select bool_or((n.rows,n.liters,n.cost) is distinct from (f.rows,f.liters,f.cost))
      from next_months n full join file_months f using(period)),false),
    coalesce((select jsonb_agg(jsonb_build_object('period',period,
      'incoming',jsonb_build_array(coalesce(n.rows,0),coalesce(n.liters,0)::text,coalesce(n.cost,0)::text),
      'current',jsonb_build_array(coalesce(b.rows,0),coalesce(b.liters,0)::text,coalesce(b.cost,0)::text))
      order by period desc) from next_months n full join prior_months b using(period)),'[]'::jsonb)
  into mismatches,monthly;
  if mismatches then
    raise sqlstate 'PT409' using message='Jumlah transaksi, liter, atau rupiah pada file tidak cocok dengan detail.';
  end if;

  select count(*) into conflicts from public.bbm_realizations n
    where n.source=p_source and exists(select from public.bbm_sheet_rows h
      where h.sync_id=p_id and (h.notif=n.notif or (h.sap_order<>'' and h.sap_order=n.sap_order)));

  if active.workbook_hash<>incoming.workbook_hash then
    blocked := 'Workbook berbeda dari salinan aktif.';
  elsif active.captured_at>=incoming.captured_at and active.id<>p_id then
    blocked := 'Ambil snapshot yang lebih baru dari salinan aktif.';
  end if;

  if p_action='publish' and active.id is distinct from p_id then
    if blocked is not null then raise sqlstate 'PT409' using message=blocked; end if;
    if active.id is distinct from p_current or conflicts is distinct from p_overlap then
      raise sqlstate 'PT409' using message='Salinan aktif atau benturan BBM berubah. Periksa ulang pratinjau.';
    end if;
    perform public.bbm_publish_sheet_snapshot(p_id);
  end if;

  return jsonb_build_object('id',p_id,'capturedAt',incoming.captured_at,'rows',incoming.expected_rows,
    'currentId',active.id,'currentCapturedAt',active.captured_at,'currentRows',active.expected_rows,
    'periods',monthly,'overlap',conflicts,'blockedReason',blocked,
    'active',p_action='publish' or coalesce(active.id=p_id,false));
exception when data_exception or integrity_constraint_violation then
  raise sqlstate 'PT400' using message='Format tanggal, kolom, atau nomor baris snapshot Sheets tidak valid.';
end;
$$;

revoke all on function public.bbm_admin_sheet_import(text,uuid,text,uuid,text,uuid,integer) from public,anon,authenticated;
grant execute on function public.bbm_admin_sheet_import(text,uuid,text,uuid,text,uuid,integer) to service_role;

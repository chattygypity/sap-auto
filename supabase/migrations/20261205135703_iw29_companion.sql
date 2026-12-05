create table public.iw29_devices (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  label text not null check (length(label) between 1 and 60),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  unique (source, id)
);

create table public.iw29_export_jobs (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  request_id uuid not null,
  requester_id uuid references auth.users(id) on delete set null,
  device_id uuid not null,
  selected_on date not null,
  claim_id uuid,
  status text not null default 'WAITING' check (status in ('WAITING','RUNNING','AWAITING_SAP_DECISION',
    'XLSX_READY','COMPLETED','CANCELLED','FAILED','CHECK_REQUIRED','EXPIRED')),
  decision_id uuid,
  decision text check (decision in ('terminate','cancel')),
  decision_expires_at timestamptz,
  upload_id uuid unique references public.iw29_uploads(id),
  receipt_id uuid references public.iw29_imports(id),
  file_name text,
  error_code text check (error_code in ('sap_failed','invalid_xlsx','interrupted','review_closed','device_revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz,
  foreign key (source, device_id) references public.iw29_devices(source, id),
  unique (source, request_id),
  unique (device_id, claim_id),
  check (status <> 'COMPLETED' or receipt_id is not null)
);

create unique index iw29_one_active_export on public.iw29_export_jobs(source)
  where status in ('WAITING','RUNNING','AWAITING_SAP_DECISION','XLSX_READY','CHECK_REQUIRED');
create index iw29_export_recent on public.iw29_export_jobs(source, created_at desc);
create index iw29_export_requester on public.iw29_export_jobs(requester_id);
create index iw29_export_receipt on public.iw29_export_jobs(receipt_id);
create index iw29_device_creator on public.iw29_devices(created_by);

alter table public.iw29_devices enable row level security;
alter table public.iw29_export_jobs enable row level security;
revoke all on public.iw29_devices, public.iw29_export_jobs from public, anon, authenticated;
grant select, insert, update on public.iw29_devices, public.iw29_export_jobs to service_role;

create function public.iw29_web_job(p_source text, p_actor uuid, p_action text, p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  job public.iw29_export_jobs%rowtype;
  pc public.iw29_devices%rowtype;
  committed uuid;
  now_at timestamptz := clock_timestamp();
  sap_day date;
begin
  if not exists (select from public.iw29_members where user_id=p_actor and role='reviewer') then
    raise sqlstate 'PT403' using message='Aksi ini memerlukan peran reviewer.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29-jobs:' || p_source, 0));
  if p_action = 'enqueue' then
    select * into job from public.iw29_export_jobs
      where source=p_source and request_id=(p_args->>'requestId')::uuid and requester_id=p_actor;
    if found then return to_jsonb(job); end if;
    update public.iw29_export_jobs set status='EXPIRED', updated_at=now_at
      where source=p_source and status='WAITING' and created_at <= now_at-interval '30 minutes';
    if exists (select from public.iw29_export_jobs where source=p_source
      and status in ('WAITING','RUNNING','AWAITING_SAP_DECISION','XLSX_READY','CHECK_REQUIRED')) then
      raise sqlstate 'PT409' using message='Masih ada ekspor aktif. Periksa statusnya terlebih dahulu.';
    end if;
    select * into pc from public.iw29_devices where source=p_source and id=(p_args->>'deviceId')::uuid
      and revoked_at is null;
    if not found then raise sqlstate 'PT404' using message='Pendamping aktif tidak ditemukan.'; end if;
    sap_day := coalesce((p_args->>'date')::date, (now_at at time zone 'Asia/Makassar')::date);
    if sap_day < date '2000-01-01' or sap_day > (now_at at time zone 'Asia/Makassar')::date then
      raise sqlstate 'PT400' using message='Tanggal awal IW29 tidak valid untuk WITA.';
    end if;
    insert into public.iw29_export_jobs (source, requester_id, request_id, device_id, selected_on)
      values (p_source, p_actor, (p_args->>'requestId')::uuid, pc.id, sap_day) returning * into job;
    return to_jsonb(job);
  end if;

  if p_action = 'revoke' then
    update public.iw29_devices set revoked_at=coalesce(revoked_at, now_at)
      where source=p_source and id=(p_args->>'deviceId')::uuid returning * into pc;
    if not found then raise sqlstate 'PT404' using message='Pendamping tidak ditemukan.'; end if;
    update public.iw29_export_jobs
      set status=case when status='WAITING' then 'CANCELLED' else 'CHECK_REQUIRED' end,
        error_code='device_revoked', updated_at=now_at
      where source=p_source and device_id=pc.id
      and status in ('WAITING','RUNNING','AWAITING_SAP_DECISION','XLSX_READY');
    return jsonb_build_object('revoked', true);
  end if;

  select * into job from public.iw29_export_jobs where source=p_source and id=(p_args->>'jobId')::uuid;
  if not found then raise sqlstate 'PT404' using message='Permintaan ekspor tidak ditemukan.'; end if;
  if job.requester_id is distinct from p_actor then
    raise sqlstate 'PT403' using message='Keputusan ini hanya untuk reviewer peminta ekspor.';
  end if;
  if p_action = 'decide' and job.status='AWAITING_SAP_DECISION'
    and job.decision_id=(p_args->>'decisionId')::uuid and job.decision_expires_at>now_at
    and job.decision is null and p_args->>'decision' in ('terminate','cancel') then
    update public.iw29_export_jobs set decision=p_args->>'decision', updated_at=now_at
      where id=job.id returning * into job;
  elsif p_action = 'cancel' and job.status='WAITING' then
    update public.iw29_export_jobs set status='CANCELLED', updated_at=now_at where id=job.id returning * into job;
  elsif p_action = 'close' and job.status='CHECK_REQUIRED' then
    select import_id into committed from public.iw29_uploads where id=job.upload_id;
    update public.iw29_export_jobs set status=case when committed is null then 'FAILED' else 'COMPLETED' end,
      receipt_id=committed, error_code=case when committed is null then 'review_closed' end, updated_at=now_at
      where id=job.id returning * into job;
  else
    raise sqlstate 'PT409' using message='Status ekspor sudah berubah. Muat ulang sebelum mengambil keputusan.';
  end if;
  return to_jsonb(job);
end
$$;

create function public.iw29_pc_job(p_source text, p_pc uuid, p_action text, p_args jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  job public.iw29_export_jobs%rowtype;
  pending public.iw29_uploads%rowtype;
  now_at timestamptz := clock_timestamp();
  claim uuid := (p_args->>'claimId')::uuid;
  current_decision uuid := (p_args->>'decisionId')::uuid;
  size_bytes integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29-jobs:' || p_source, 0));
  update public.iw29_devices set last_seen_at=now_at
    where source=p_source and id=p_pc and revoked_at is null;
  if not found then raise sqlstate 'PT401' using message='Kunci Pendamping tidak berlaku.'; end if;
  if p_action='ping' then return jsonb_build_object('version',1); end if;
  if p_action='claim' and claim is not null then
    select * into job from public.iw29_export_jobs where source=p_source and device_id=p_pc and claim_id=claim;
    if found then return to_jsonb(job); end if;
    update public.iw29_export_jobs set status='EXPIRED', updated_at=now_at where source=p_source
      and status='WAITING' and created_at <= now_at-interval '30 minutes';
    update public.iw29_export_jobs set status='RUNNING', claim_id=claim, updated_at=now_at, last_seen_at=now_at
      where source=p_source and device_id=p_pc and status='WAITING'
        and exists (select from public.iw29_members m where m.user_id=iw29_export_jobs.requester_id and m.role='reviewer')
      returning * into job;
    if found then return to_jsonb(job); end if;
    return null;
  end if;

  select * into job from public.iw29_export_jobs where source=p_source and device_id=p_pc
    and claim_id=claim and id=(p_args->>'jobId')::uuid;
  if not found then raise sqlstate 'PT404' using message='Pekerjaan ini tidak diklaim oleh Pendamping tersebut.'; end if;
  if p_action='heartbeat' or p_action='read' then
    if p_action='heartbeat' and job.status in ('RUNNING','AWAITING_SAP_DECISION','XLSX_READY') then
      update public.iw29_export_jobs set last_seen_at=now_at where id=job.id returning * into job;
    end if;
    return to_jsonb(job);
  end if;
  if job.status in ('COMPLETED','CANCELLED','FAILED','EXPIRED') then return to_jsonb(job); end if;

  if p_action='waitDuplicateLogin' and current_decision is not null then
    if job.status='RUNNING' and job.decision_id is null then
      update public.iw29_export_jobs set status='AWAITING_SAP_DECISION', decision_id=current_decision,
        decision_expires_at=now_at+interval '5 minutes', updated_at=now_at
        where id=job.id returning * into job;
    end if;
    if job.decision_id is distinct from current_decision then
      raise sqlstate 'PT409' using message='Dialog SAP ini sudah diganti.';
    end if;
    if job.decision_expires_at<=now_at or job.status='CHECK_REQUIRED' then
      return to_jsonb(job) || jsonb_build_object('decision','cancel');
    end if;
    if job.status='AWAITING_SAP_DECISION' and job.decision='terminate' then
      update public.iw29_export_jobs set status='RUNNING', updated_at=now_at where id=job.id returning * into job;
    end if;
    return to_jsonb(job);
  end if;

  if p_action='prepare' and job.status in ('RUNNING','XLSX_READY','CHECK_REQUIRED') then
    if job.requester_id is null then raise sqlstate 'PT409' using message='Akun peminta sudah tidak tersedia.'; end if;
    size_bytes := (p_args->>'size')::integer;
    if size_bytes is null or size_bytes not between 1 and 10485760 or
      (p_args->>'date')::date is distinct from job.selected_on then
      raise sqlstate 'PT400' using message='Tanggal pilihan atau ukuran XLSX tidak cocok dengan permintaan.';
    end if;
    if job.upload_id is null then
      insert into public.iw29_uploads(source,user_id,file_name,byte_size)
        values (p_source,job.requester_id,p_args->>'name',size_bytes) returning * into pending;
      update public.iw29_export_jobs set upload_id=pending.id, file_name=pending.file_name,
        status='XLSX_READY', updated_at=now_at, error_code=null where id=job.id returning * into job;
    else
      select * into strict pending from public.iw29_uploads where id=job.upload_id;
      if pending.file_name is distinct from p_args->>'name' or pending.byte_size is distinct from size_bytes then
        raise sqlstate 'PT409' using message='Gunakan XLSX asli yang sudah terkait ke permintaan ini.';
      end if;
      if job.status='CHECK_REQUIRED' then
        update public.iw29_export_jobs set status='XLSX_READY', updated_at=now_at, error_code=null
          where id=job.id returning * into job;
      end if;
    end if;
    return to_jsonb(job);
  end if;

  if p_action='finalize' and job.status='XLSX_READY' then
    select * into pending from public.iw29_uploads where id=job.upload_id and import_id is not null;
    if not found then raise sqlstate 'PT409' using message='Tanda terima impor belum tersedia.'; end if;
    update public.iw29_export_jobs set status='COMPLETED', receipt_id=pending.import_id,
      updated_at=now_at, error_code=null where id=job.id returning * into job;
    return to_jsonb(job);
  end if;
  if p_action='finish' and p_args->>'result' in ('cancelled','sap_failed','invalid_xlsx','interrupted') then
    if job.upload_id is not null then
      select * into pending from public.iw29_uploads where id=job.upload_id and import_id is not null;
      if found then
        update public.iw29_export_jobs set status='COMPLETED', receipt_id=pending.import_id,
          updated_at=now_at, error_code=null where id=job.id returning * into job;
        return to_jsonb(job);
      end if;
    end if;
    update public.iw29_export_jobs set updated_at=now_at,
      status=case p_args->>'result' when 'cancelled' then 'CANCELLED'
        when 'interrupted' then 'CHECK_REQUIRED' else 'FAILED' end,
      error_code=case when p_args->>'result'='cancelled' then null else p_args->>'result' end
      where id=job.id returning * into job;
    return to_jsonb(job);
  end if;
  raise sqlstate 'PT409' using message='Aksi Pendamping tidak cocok dengan status pekerjaan.';
end
$$;

revoke all on function public.iw29_web_job(text,uuid,text,jsonb),
  public.iw29_pc_job(text,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.iw29_web_job(text,uuid,text,jsonb),
  public.iw29_pc_job(text,uuid,text,jsonb) to service_role;

alter table public.iw29_export_jobs
  add column cancelled_by uuid references auth.users(id) on delete set null;

create function public.iw29_cancel_export(p_source text, p_actor uuid, p_job uuid, p_expected_status text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  job public.iw29_export_jobs%rowtype;
  committed uuid;
  now_at timestamptz;
begin
  if not exists (select from public.iw29_members where user_id=p_actor and role='reviewer') then
    raise sqlstate 'PT403' using message='Aksi ini memerlukan peran reviewer.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29-jobs:' || p_source,0));
  now_at := clock_timestamp();
  select * into job from public.iw29_export_jobs where source=p_source and id=p_job;
  if not found then raise sqlstate 'PT404' using message='Permintaan ekspor tidak ditemukan.'; end if;
  if job.status='CANCELLED' then return to_jsonb(job); end if;
  if job.status is distinct from p_expected_status
    or job.status not in ('WAITING','CHECK_REQUIRED','RUNNING','AWAITING_SAP_DECISION','XLSX_READY') then
    raise sqlstate 'PT409' using message='Status ekspor sudah berubah. Muat ulang antrean sebelum membatalkan.';
  end if;

  if job.status in ('RUNNING','AWAITING_SAP_DECISION','XLSX_READY')
    and greatest(job.last_seen_at, job.updated_at, (
      select last_seen_at from public.iw29_devices
      where source=p_source and id=job.device_id and revoked_at is null
    )) > now_at-interval '2 minutes' then
    raise sqlstate 'PT409' using message='Pendamping masih merespons. Tunggu pekerjaan selesai atau periksa PC.';
  end if;

  -- Kunci baris yang sama dengan iw29_commit_import agar pembatalan dan
  -- penyimpanan tanda terima diputuskan secara berurutan.
  if job.upload_id is not null then
    select import_id into committed from public.iw29_uploads where id=job.upload_id for update;
  end if;
  update public.iw29_export_jobs
    set status=case when committed is null then 'CANCELLED' else 'COMPLETED' end,
      receipt_id=committed, error_code=null, updated_at=clock_timestamp(),
      cancelled_by=case when committed is null then p_actor end
    where id=job.id returning * into job;
  return to_jsonb(job);
end
$$;

create function public.iw29_reject_cancelled_export_import()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if exists (
    select from public.iw29_export_jobs where upload_id=new.id and status='CANCELLED'
  ) then
    raise sqlstate 'PT409' using message='Antrean ekspor sudah dibatalkan.';
  end if;
  return new;
end
$$;

create trigger iw29_reject_cancelled_export_import
  before update of import_id on public.iw29_uploads
  for each row when (old.import_id is null and new.import_id is not null)
  execute function public.iw29_reject_cancelled_export_import();

revoke all on function public.iw29_cancel_export(text,uuid,uuid,text),
  public.iw29_reject_cancelled_export_import() from public, anon, authenticated;
grant execute on function public.iw29_cancel_export(text,uuid,uuid,text) to service_role;

notify pgrst,'reload schema';

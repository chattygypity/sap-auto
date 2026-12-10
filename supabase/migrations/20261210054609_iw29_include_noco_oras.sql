create or replace function public.iw29_is_actionable(p_status text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(upper(btrim(regexp_replace(p_status,'[[:space:]]+',' ','g')))
    in ('NOPR ORAS','NOCO ORAS'),false)
$$;

create or replace function public.iw29_commit_import(
  p_upload uuid, p_user uuid, p_sha256 text, p_selected date,
  p_exported timestamptz, p_rows jsonb, p_read integer default null
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  upload_row public.iw29_uploads%rowtype;
  receipt public.iw29_imports%rowtype;
  result_counts jsonb;
  totals jsonb;
  existing_receipt boolean;
  expanded_coverage boolean := false;
  eligible integer;
  from_filtered_parser boolean := p_read is not null;
begin
  select * into strict upload_row from public.iw29_uploads
    where id = p_upload and user_id = p_user for update;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bbm:' || upload_row.source,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:' || upload_row.source, 0));

  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise sqlstate 'PT400' using message='Data impor IW29 tidak valid.';
  end if;
  -- Accept the previous web build during rollout, which sends the full sheet.
  if not from_filtered_parser then
    p_read := jsonb_array_length(p_rows);
    select coalesce(jsonb_agg(row_data),'[]'::jsonb) into p_rows
    from jsonb_array_elements(p_rows) row_data
    where public.iw29_is_actionable(row_data->'data'->>'systemStatus');
  end if;
  eligible := jsonb_array_length(p_rows);
  if p_read not between eligible and 15000 or exists(
    select from jsonb_array_elements(p_rows) row_data
    where not public.iw29_is_actionable(row_data->'data'->>'systemStatus')
  ) then
    raise sqlstate 'PT400' using message='Impor IW29 hanya menerima baris NOPR ORAS atau NOCO ORAS.';
  end if;
  totals:=jsonb_build_object('read',p_read,'eligible',eligible,'skipped',p_read-eligible);

  select * into receipt from public.iw29_imports
    where source = upload_row.source and sha256 = p_sha256;
  existing_receipt:=found;
  if existing_receipt then
    if upload_row.import_id is not null and upload_row.import_id <> receipt.id then
      raise exception 'Sesi unggah sudah terhubung ke file lain';
    end if;
    -- Re-imports of the same workbook can recover rows excluded by the former status filter.
    expanded_coverage:=from_filtered_parser and receipt.archived_at is null
      and eligible>coalesce((receipt.counts->>'eligible')::integer,0)
      and exists(select from jsonb_array_elements(p_rows) row_data
        where row_data->'data'->>'systemStatus'='NOCO ORAS');
    if not expanded_coverage then
      if from_filtered_parser and not (receipt.counts ? 'read') then
        update public.iw29_imports set counts = receipt.counts || totals
          where id=receipt.id returning * into receipt;
      end if;
      if receipt.archived_at is null and (not (receipt.counts ? 'autoRecorded') or (receipt.counts->>'autoReview')::integer>0) then
        result_counts:=public.bbm_record_iw29(upload_row.source,p_user,receipt.id,p_rows);
        update public.iw29_imports set counts = receipt.counts || result_counts where id=receipt.id returning * into receipt;
      end if;
      update public.iw29_uploads set import_id = receipt.id where id = p_upload;
      return to_jsonb(receipt) || jsonb_build_object('already', true);
    end if;
  end if;

  if not existing_receipt and upload_row.import_id is not null then
    raise exception 'Impor atau jumlah baris tidak valid';
  end if;

  if not existing_receipt then
    insert into public.iw29_imports (source, sha256, file_name, object_path, selected_on, exported_at)
      values (upload_row.source, p_sha256, upload_row.file_name, upload_row.id::text || '.xlsx',
        p_selected, p_exported)
      returning * into receipt;
  end if;

  with incoming as (
    select distinct on (r.snapshot_key) r.*
    from jsonb_to_recordset(p_rows) as r(snapshot_key text, row_number integer, notif text,
      valid_notif boolean, status text, indication boolean, reason text, data jsonb)
    order by r.snapshot_key, r.row_number
  ), fresh as (
    select i.*, i.valid_notif and (
      row_number() over (partition by i.notif order by i.row_number, i.snapshot_key) > 1
      or exists (
        select from public.iw29_snapshots s
        where s.source = upload_row.source and s.valid_notif and s.notif = i.notif
      )
    ) as revision
    from incoming i
    where not exists (
      select from public.iw29_snapshots s
      where s.source = upload_row.source and s.snapshot_key = i.snapshot_key
    )
  ), saved as (
    insert into public.iw29_snapshots (source, snapshot_key, import_id, exported_at, row_number,
      notif, valid_notif, status, indication, reason, data)
    select upload_row.source, snapshot_key, receipt.id, receipt.exported_at, row_number,
      notif, valid_notif, status, indication, reason, data from fresh
    returning snapshot_key
  )
  select jsonb_build_object(
    'ready', count(*) filter (where not f.revision and f.status = 'SIAP'),
    'review', count(*) filter (where not f.revision and f.status = 'TINJAU' and f.indication),
    'other', count(*) filter (where not f.revision and not f.indication),
    'revisions', count(*) filter (where f.revision),
    'duplicates', jsonb_array_length(p_rows) - count(*)
  ) into result_counts from fresh f join saved s using (snapshot_key);

  if expanded_coverage then
    select jsonb_object_agg(k,coalesce((receipt.counts->>k)::integer,0)+(result_counts->>k)::integer)
      into result_counts from unnest(array['ready','review','other','revisions']) k;
    result_counts:=result_counts || jsonb_build_object('duplicates',greatest(0,eligible
      -(select sum(value::integer) from jsonb_each_text(result_counts))));
  end if;

  update public.iw29_imports set counts = totals || result_counts
    || public.bbm_record_iw29(upload_row.source,p_user,receipt.id,p_rows) where id = receipt.id returning * into receipt;
  update public.iw29_uploads set import_id = receipt.id where id = p_upload;
  return to_jsonb(receipt) || jsonb_build_object('already',existing_receipt,'reprocessed',expanded_coverage);
end;
$$;

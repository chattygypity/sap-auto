create table public.iw29_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('reviewer', 'operator'))
);

create table public.iw29_imports (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  file_name text not null,
  object_path text not null,
  selected_on date not null,
  exported_at timestamptz not null,
  imported_at timestamptz not null default now(),
  counts jsonb not null default '{}'::jsonb,
  unique (source, sha256)
);

create table public.iw29_uploads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null,
  file_name text not null,
  byte_size integer not null check (byte_size between 1 and 10485760),
  created_at timestamptz not null default now(),
  import_id uuid references public.iw29_imports(id)
);

create table public.iw29_snapshots (
  source text not null,
  snapshot_key text not null check (snapshot_key ~ '^[0-9a-f]{32}$'),
  import_id uuid not null references public.iw29_imports(id),
  exported_at timestamptz not null,
  row_number integer not null check (row_number > 0),
  notif text not null,
  valid_notif boolean not null,
  status text not null check (status in ('SIAP', 'TINJAU')),
  indication boolean not null,
  reason text not null,
  data jsonb not null,
  primary key (source, snapshot_key)
);

create index iw29_imports_recent on public.iw29_imports (source, imported_at desc, id);
create index iw29_uploads_import on public.iw29_uploads (import_id);
create index iw29_uploads_user on public.iw29_uploads (user_id);
create index iw29_snapshots_import on public.iw29_snapshots (import_id);
create index iw29_snapshots_revision on public.iw29_snapshots
  (source, notif, exported_at desc, row_number, snapshot_key) where valid_notif;

create view public.iw29_candidates with (security_invoker = true) as
select s.*
from public.iw29_snapshots s
where not s.valid_notif or s.snapshot_key = (
  select h.snapshot_key from public.iw29_snapshots h
  where h.source = s.source and h.valid_notif and h.notif = s.notif
  order by h.exported_at desc, h.row_number, h.snapshot_key
  limit 1
);

alter table public.iw29_members enable row level security;
alter table public.iw29_imports enable row level security;
alter table public.iw29_uploads enable row level security;
alter table public.iw29_snapshots enable row level security;

revoke all on public.iw29_members, public.iw29_imports, public.iw29_uploads,
  public.iw29_snapshots, public.iw29_candidates from public, anon, authenticated;
grant select on public.iw29_members, public.iw29_snapshots, public.iw29_candidates,
  public.iw29_imports to service_role;
grant select, insert, update on public.iw29_uploads to service_role;
grant insert, update on public.iw29_imports to service_role;
grant insert on public.iw29_snapshots to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('iw29-private', 'iw29-private', false, 10485760,
  array['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

create function public.iw29_commit_import(
  p_upload uuid, p_user uuid, p_sha256 text, p_selected date,
  p_exported timestamptz, p_rows jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  upload_row public.iw29_uploads%rowtype;
  receipt public.iw29_imports%rowtype;
  result_counts jsonb;
begin
  select * into strict upload_row from public.iw29_uploads
    where id = p_upload and user_id = p_user for update;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('iw29:' || upload_row.source, 0));

  select * into receipt from public.iw29_imports
    where source = upload_row.source and sha256 = p_sha256;
  if found then
    if upload_row.import_id is not null and upload_row.import_id <> receipt.id then
      raise exception 'Sesi unggah sudah terhubung ke file lain';
    end if;
    update public.iw29_uploads set import_id = receipt.id where id = p_upload;
    return to_jsonb(receipt) || jsonb_build_object('already', true);
  end if;

  if upload_row.import_id is not null or jsonb_typeof(p_rows) <> 'array'
      or jsonb_array_length(p_rows) not between 1 and 15000 then
    raise exception 'Impor atau jumlah baris tidak valid';
  end if;

  insert into public.iw29_imports (source, sha256, file_name, object_path, selected_on, exported_at)
    values (upload_row.source, p_sha256, upload_row.file_name, upload_row.id::text || '.xlsx',
      p_selected, p_exported)
    returning * into receipt;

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
    select upload_row.source, snapshot_key, receipt.id, p_exported, row_number,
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

  update public.iw29_imports set counts = result_counts where id = receipt.id returning * into receipt;
  update public.iw29_uploads set import_id = receipt.id where id = p_upload;
  return to_jsonb(receipt) || jsonb_build_object('already', false);
end;
$$;

revoke all on function public.iw29_commit_import(uuid, uuid, text, date, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function public.iw29_commit_import(uuid, uuid, text, date, timestamptz, jsonb)
  to service_role;

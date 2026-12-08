create table public.iw29_cost_centers (
  cost_center text primary key check (cost_center ~ '^[0-9]+$'),
  unit text not null check (length(btrim(unit)) > 0)
);

alter table public.iw29_cost_centers enable row level security;
revoke all on public.iw29_cost_centers from public, anon, authenticated, service_role;
grant select on public.iw29_cost_centers to service_role;

-- Restate the existing RKAP labels for the 2026 comparison period.
-- IW29 labels are paired only when their department cost center matches the
-- budget cost center. Do not infer a correspondence for reorganized departments.
with requested(source, unit_code, actual_department, valid_until) as (
  select u.source, u.code, u.label, date '2027-01-01'
  from public.rkap_units u
  join public.rkap_unit_aliases seeded
    on seeded.source = u.source and seeded.unit_code = u.code
    and seeded.actual_department = u.label and seeded.actual_unit = ''
    and seeded.valid_from = date '2027-01-01'
  where u.source = 'iw29'

  union all

  select u.source, u.code, names.actual_department, null::date
  from (values
    ('4101000000', 'Direktorat Utama'),
    ('4101100000', 'Departemen Internal Audit'),
    ('4101200000', 'Dept. Komunikasi, Hukum & Sarana Umum'),
    ('4102000000', 'Direktur Produksi'),
    ('4102100000', 'Dept. of Mining & Power Plant'),
    ('4102300000', 'Departemen Produksi Semen'),
    ('4102400000', 'Departemen Pemeliharaan'),
    ('4102700000', 'Dept. of Production Planning & Control'),
    ('4105000000', 'Direktur Keuangan dan SDM'),
    ('4105300000', 'Department of Human Capital & GRC'),
    ('4106000000', 'Dewan Komisaris')
  ) as names(cost_center, actual_department)
  join public.rkap_units u on u.source = 'iw29' and u.cost_center = names.cost_center
  where exists (
    select 1 from public.iw29_cost_centers m
    where m.cost_center = names.cost_center and m.dept = names.actual_department
  )
)
insert into public.rkap_unit_aliases (
  source, unit_code, actual_department, actual_unit, valid_from, valid_until
)
select r.source, r.unit_code, r.actual_department, '', date '2026-01-01', r.valid_until
from requested r
where not exists (
  select 1 from public.rkap_unit_aliases existing
  where existing.source = r.source and existing.actual_unit = ''
    and lower(btrim(existing.actual_department)) = lower(btrim(r.actual_department))
    and existing.valid_from < coalesce(r.valid_until, date 'infinity')
    and date '2026-01-01' < coalesce(existing.valid_until, date 'infinity')
)
on conflict (source, actual_department, actual_unit, valid_from) do nothing;
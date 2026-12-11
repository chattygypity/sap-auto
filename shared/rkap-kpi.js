const numberOrNull = value => value == null ? null : Number(value);

export function rkapMetric(actualValue, planValue, closed) {
  const actual = numberOrNull(actualValue);
  const plan = numberOrNull(planValue);
  const delta = actual == null || plan == null ? null : actual - plan;
  let status = "Sementara";
  if (plan == null) status = "Belum ada RKAP";
  else if (plan === 0 && actual > 0) status = "Realisasi pada pagu nol";
  else if (actual == null) status = "Realisasi belum tersedia";
  else if (closed && delta != null) status = delta > 0 ? "Melebihi pagu" : "Dalam pagu";
  return { actual, plan, delta, remaining: delta == null ? null : -delta,
    percentage: plan > 0 && actual != null ? actual / plan : null, status };
}

export const rkapMonthName = month => new Intl.DateTimeFormat("id-ID", {
  month: "short", year: "numeric", timeZone: "UTC"
}).format(new Date(month + "T00:00:00Z"));

export const rkapLanes = { sheets: "Salinan Google Sheets", pilot: "Pilot Supabase" };
export const rkapPeriods = { open: "Sementara", closed: "Ditutup", future: "Belum berjalan", unavailable: "Sumber belum tersedia" };
export const rkapExceptions = {
  unmapped: "Belum dipetakan", no_budget: "Tanpa pagu", zero_budget: "Realisasi pada pagu nol"
};

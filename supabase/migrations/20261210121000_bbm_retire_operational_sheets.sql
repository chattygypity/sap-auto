-- Retire the transition snapshot as an operational source for IW29 and BBM.
-- The stored snapshot and its tariff catalog remain available to recovery and master-data tools.
create or replace view public.iw29_work_items with (security_invoker=true) as
select c.*, coalesce(q.request_type,public.iw29_request_kind(c.data->>'description')) as request_type,
  public.iw29_has_completed_bbm(c.data) as sap_completed,
  case when public.iw29_is_actionable(c.data->>'systemStatus') then
    coalesce(i.reason,case
      when not public.iw29_has_completed_bbm(c.data) then 'Nomor order SAP belum tersedia atau belum valid.'
      when r.id is null then 'Realisasi belum masuk laporan. Impor ulang data SAP.'
    end)
  end as sap_review,
  r.status as realization_status, false as sheets_recorded
from public.iw29_candidates c
left join public.bbm_requests q on q.source=c.source and q.notif=c.notif
left join public.iw29_bbm_review i on i.source=c.source and i.snapshot_key=c.snapshot_key
left join public.bbm_realizations r on r.source=c.source and r.notif=c.notif;

-- Preserve the installed tariff and master catalog lookups, including staged rollouts.
do $retire_sheets$
declare
  rule record;
  definition text;
begin
  for rule in
    select * from (values
      ('public.bbm_record_iw29(text,uuid,uuid,jsonb)',
        $pattern$or exists[(]select from public[.]bbm_sheet_rows h where h[.]sync_id=catalog[.]id[[:space:]]+and [(]h[.]notif=c[.]notif or [(]h[.]sap_order<>'' and h[.]sap_order=order_no[)][)][)] then$pattern$,
        'then'),
      ('public.bbm_process_request(text,uuid,jsonb)',
        $pattern$or exists[(]select from public[.]bbm_sheet_current c join public[.]bbm_sheet_rows r on r[.]sync_id=c[.]sync_id[[:space:]]+where c[.]source=p_source and r[.]notif=snap[.]notif[)]$pattern$,
        ''),
      ('public.bbm_post(text,uuid,text,jsonb)',
        $pattern$if exists [(]select from public[.]bbm_sheet_rows where sync_id=catalog[.]id and[[:space:]]*[(]notif=ref or [(]order_no is not null and sap_order=order_no[)][)][)] then[[:space:]]*raise sqlstate 'PT409' using message='Notifikasi atau order sudah tercatat pada salinan Google Sheets[.]';[[:space:]]*end if;$pattern$,
        ''),
      ('public.iw29_pipeline(text,uuid,text,text,text,integer,integer)',
        $pattern$coalesce[(]t[.]plate,r[.]plate,sheet[.]plate[)]$pattern$,
        'coalesce(t.plate,r.plate)'),
      ('public.iw29_pipeline(text,uuid,text,text,text,integer,integer)',
        $pattern$coalesce[(]r[.]status,case when c[.]sheets_recorded then 'SHEETS' else 'NOT_RECORDED' end[)]$pattern$,
        $replacement$coalesce(r.status,'NOT_RECORDED')$replacement$),
      ('public.iw29_pipeline(text,uuid,text,text,text,integer,integer)',
        $pattern$left join public[.]bbm_sheet_current sync on sync[.]source=c[.]source[[:space:]]+left join lateral [(][[:space:]]*select s[.]plate from public[.]bbm_sheet_rows s where s[.]sync_id=sync[.]sync_id and s[.]notif=c[.]notif[[:space:]]+order by s[.]sheet_row limit 1[[:space:]]*[)] sheet on true$pattern$,
        ''),
      ('public.iw29_pipeline(text,uuid,text,text,text,integer,integer)',
        $pattern$ or sheet[.]plate is not null$pattern$,
        ''),
      ('public.bbm_report(text,text,date,text,text,text,integer,integer)',
        $pattern$overlap as [(][[:space:]]*select count[(][*][)] n from public[.]bbm_realizations r where r[.]source=p_source$pattern$,
        $replacement$overlap as (
  select count(*) n from public.bbm_realizations r where p_lane<>'pilot' and r.source=p_source$replacement$)
    ) as changes(signature,pattern,replacement)
  loop
    definition:=pg_get_functiondef(rule.signature::regprocedure);
    if regexp_count(definition,rule.pattern)<>1 then
      raise exception 'Definisi % tidak cocok dengan penghentian sumber Sheets.',rule.signature;
    end if;
    execute regexp_replace(definition,rule.pattern,rule.replacement);
  end loop;
end;
$retire_sheets$;

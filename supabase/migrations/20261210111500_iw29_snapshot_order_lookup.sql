-- The import checks whether a SAP order is already used by another notification.
-- Match the source, order expression, and valid-notification predicate in that lookup.
create index if not exists iw29_snapshots_source_sap_order
  on public.iw29_snapshots (source, (data->>'order'))
  where valid_notif;

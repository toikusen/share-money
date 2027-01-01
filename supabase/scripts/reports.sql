-- supabase/scripts/reports.sql
-- Operator step, NOT a migration. Needs 0039. What is open, oldest first; or closes one.
--
--   psql -f supabase/scripts/reports.sql
--   psql -v close=<uuid of the report> -f supabase/scripts/reports.sql
--
-- What to do about one: remove_content.sql and suspend_account.sql, with its target_id and about_id.
-- What a report quoted goes 90 days after it was closed. Never commit real ids to this repository.
\set ON_ERROR_STOP on
\pset pager off
\x auto
SELECT drop_old_snapshots() \g /dev/null
\if :{?close}
  UPDATE reports SET closed_at = now() WHERE id = :'close' AND closed_at IS NULL RETURNING id AS closed;
\endif
SELECT r.id, r.created_at, age(now(), r.created_at) AS waiting, r.kind, r.target_id, r.trip_id, r.trip_name, r.about_id, r.about_name, r.reporter_id,
  -- 「綁定自『…』」 on the members page: for that name, remove_content.sql with kind=member and this offline_id
  CASE WHEN r.kind = 'member' THEN (SELECT jsonb_agg(jsonb_build_object('offline_id', b.offline_id, 'name', b.offline_name))
    FROM member_bindings b WHERE b.trip_id = r.trip_id AND b.user_id = r.target_id) END AS taken_over,
  (SELECT jsonb_agg(s.content ORDER BY s.id) FROM report_snapshots s WHERE s.report_id = r.id) AS said
FROM reports r WHERE r.closed_at IS NULL ORDER BY r.created_at;

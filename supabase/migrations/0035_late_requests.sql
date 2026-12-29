-- 0035: a request that arrives late does not replace what was saved after it.
--
-- Goes live before the website: the functions in use keep their names and answers.
-- Only approve_expense and reject_expense change: they decide a settlement that is
-- still pending, never one that is already decided. Needs 0034. Safe to re-run.
-- Design: docs/design/SHARE-LATE-1-late-requests.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0035_late_requests.sql
-- Rollback: supabase/rollback/0035_late_requests.sql, in this order: website, 0035,
-- 0034, 0033.

-- Adding the column needs the table for a moment: rather fail than queue up everybody.
SET lock_timeout = '5s';

-- ============================================================
-- 1. The version of an expense: one higher with every change, whoever makes it
--    and with whatever function. Only ever compared, so it may skip numbers.
-- ============================================================

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
-- The version an edit left behind; NULL for everything recorded by 0033.
ALTER TABLE write_requests ADD COLUMN IF NOT EXISTS expense_version integer;

CREATE OR REPLACE FUNCTION bump_expense_version()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION bump_expense_version() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER expenses_version BEFORE UPDATE ON expenses
  FOR EACH ROW EXECUTE FUNCTION bump_expense_version();

-- A merge may change the shares alone. Not for settlements: they cannot be
-- edited, and confirming one should not touch its row in expenses.
CREATE OR REPLACE FUNCTION bump_version_of_splits()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE expenses SET version = version
  WHERE kind = 'expense' AND id IN (SELECT expense_id FROM changed);
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION bump_version_of_splits() FROM public, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER expense_splits_version_update AFTER UPDATE ON expense_splits
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION bump_version_of_splits();
CREATE OR REPLACE TRIGGER expense_splits_version_delete AFTER DELETE ON expense_splits
  REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION bump_version_of_splits();

-- ============================================================
-- 2. Editing and deleting, from a given version only
-- ============================================================

-- change_expense (0034), unless the expense is no longer what the form started
-- from. p_version: when the form was opened. p_earlier: what this same form sent
-- before; a later version of my own form may replace those.
-- Returns {status}:
--   saved         with {actor, before, after}
--   already_done  this very request was saved, and nothing changed since
--   conflict      nothing written; {current} is what the expense is now
--   gone          nothing written, it was deleted
-- was_saved on the last two: this very request was saved before that happened.
CREATE OR REPLACE FUNCTION save_expense(
  p_request_id uuid,
  p_version    integer,
  p_earlier    uuid[],
  p_expense_id uuid,
  p_title      text,
  p_amount     numeric,
  p_currency   text,
  p_paid_by    uuid,
  p_paid_at    timestamptz,
  p_splits     jsonb,
  p_note       text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense expenses%ROWTYPE;
  v_request write_requests%ROWTYPE;
  v_digest  text := md5(jsonb_build_array('edit', p_expense_id, p_title, p_amount, p_currency, p_paid_by,
                                          p_paid_at AT TIME ZONE 'UTC', p_splits, p_note)::text);
  v_saved   boolean;
  v_answer  jsonb;
BEGIN
  IF p_request_id IS NULL OR p_version IS NULL THEN RAISE EXCEPTION 'VERSION_REQUIRED'; END IF;

  -- Trip row first (0029), then the expense: a direct DELETE does not lock the trip.
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id FOR UPDATE;
  SELECT * INTO v_request FROM write_requests WHERE user_id = auth.uid() AND request_id = p_request_id;
  v_saved := coalesce(v_request.digest = v_digest AND v_request.expense_version IS NOT NULL, false);

  IF v_expense.id IS NULL THEN RETURN jsonb_build_object('status', 'gone', 'was_saved', v_saved); END IF;
  -- Before anything is said about its content
  IF v_expense.created_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;
  IF v_expense.kind = 'settlement' THEN RAISE EXCEPTION 'SETTLEMENT_NOT_EDITABLE'; END IF;

  IF v_saved AND v_request.expense_version = v_expense.version THEN
    RETURN jsonb_build_object('status', 'already_done');
  END IF;
  IF v_request.request_id IS NOT NULL OR NOT (
    p_version = v_expense.version
    OR EXISTS (SELECT 1 FROM write_requests w
               WHERE w.user_id = auth.uid() AND w.request_id = ANY (p_earlier)
                 AND w.expense_id = p_expense_id AND w.expense_version = v_expense.version)
  ) THEN
    RETURN jsonb_build_object('status', 'conflict', 'was_saved', v_saved, 'current', expense_now(p_expense_id));
  END IF;

  v_answer := change_expense(p_expense_id, p_title, p_amount, p_currency, p_paid_by, p_paid_at, p_splits, p_note);
  INSERT INTO write_requests (user_id, request_id, trip_id, digest, expense_id, expense_version)
  SELECT auth.uid(), p_request_id, e.trip_id, v_digest, e.id, e.version FROM expenses e WHERE e.id = p_expense_id;
  RETURN jsonb_build_object('status', 'saved') || v_answer;
END;
$$;
REVOKE EXECUTE ON FUNCTION save_expense(uuid, integer, uuid[], uuid, text, numeric, text, uuid, timestamptz, jsonb, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION save_expense(uuid, integer, uuid[], uuid, text, numeric, text, uuid, timestamptz, jsonb, text) TO authenticated;

-- What a blocked request is told. No permission check: internal.
CREATE OR REPLACE FUNCTION expense_now(p_expense_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT notice_record(e.id) || jsonb_build_object('note', e.note, 'version', e.version) FROM expenses e WHERE e.id = p_expense_id;
$$;
REVOKE EXECUTE ON FUNCTION expense_now(uuid) FROM public, anon, authenticated, service_role;

-- remove_expense (0034), unless it was changed since it was on the screen.
-- Returns {status}: deleted with {actor, before}, gone, or conflict with {current}.
CREATE OR REPLACE FUNCTION drop_expense(p_expense_id uuid, p_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_expense expenses%ROWTYPE;
BEGIN
  IF p_version IS NULL THEN RAISE EXCEPTION 'VERSION_REQUIRED'; END IF;
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id FOR UPDATE;
  IF v_expense.id IS NULL THEN RETURN jsonb_build_object('status', 'gone'); END IF;
  IF v_expense.created_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;
  IF v_expense.version <> p_version THEN
    RETURN jsonb_build_object('status', 'conflict', 'current', expense_now(p_expense_id));
  END IF;
  RETURN jsonb_build_object('status', 'deleted') || remove_expense(p_expense_id);
END;
$$;
REVOKE EXECUTE ON FUNCTION drop_expense(uuid, integer) FROM public, anon;
GRANT  EXECUTE ON FUNCTION drop_expense(uuid, integer) TO authenticated;

-- ============================================================
-- 3. Settlements: the first answer counts
-- ============================================================

-- approve / reject: 0029's bodies; the UPDATE takes pending rows only.
CREATE OR REPLACE FUNCTION approve_expense(p_expense_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed int;
  v_all_approved boolean;
  v_expense expenses%ROWTYPE;
BEGIN
  -- Trip row first (0029); the expense is read after the lock, because a bind
  -- or unbind that just finished may have changed its payer or owner.
  PERFORM 1 FROM trips
  WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR SHARE;

  -- Only settlements are confirmed (0028). A stale tab approving an expense
  -- has nothing left to do.
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id;
  IF v_expense.kind IS DISTINCT FROM 'settlement' THEN RETURN NULL; END IF;

  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = p_expense_id AND approval_status = 'rejected') THEN
    RAISE EXCEPTION 'EXPENSE_REJECTED';
  END IF;

  UPDATE expense_splits SET approval_status = 'approved'
  WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status = 'pending';
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  IF v_changed = 0 THEN
    -- Rejected while this waited for the row (0035)
    IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status = 'rejected') THEN
      RAISE EXCEPTION 'EXPENSE_REJECTED';
    END IF;
    RETURN NULL;
  END IF;

  -- A settlement's only split is the receiver, so this approval IS the
  -- confirmation. paid_by is the debtor who recorded it.
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_expense.trip_id, auth.uid(), 'settlement.confirmed',
          jsonb_build_object('amount', v_expense.amount, 'currency', v_expense.currency,
                             'from_user', v_expense.paid_by));

  SELECT bool_and(approval_status = 'approved') INTO v_all_approved
  FROM expense_splits WHERE expense_id = p_expense_id;

  IF v_all_approved THEN RETURN p_expense_id; END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION approve_expense(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION approve_expense(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION reject_expense(p_expense_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed int;
  v_expense expenses%ROWTYPE;
BEGIN
  -- Trip row first (0029); the expense is read after the lock, because a bind
  -- or unbind that just finished may have changed its payer or owner.
  PERFORM 1 FROM trips
  WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR SHARE;

  -- Only settlements can be rejected (0028). Refuse loudly: a stale tab must
  -- not take an expense out of the balance, nor believe that it did.
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id;
  IF v_expense.kind IS DISTINCT FROM 'settlement' THEN
    RAISE EXCEPTION 'EXPENSE_APPROVAL_REMOVED';
  END IF;

  UPDATE expense_splits SET approval_status = 'rejected'
  WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status = 'pending';
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  IF v_changed = 0 THEN
    -- Whatever arrives late, a confirmed settlement stays confirmed (0035).
    IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status = 'approved') THEN
      RAISE EXCEPTION 'SETTLEMENT_CONFIRMED';
    END IF;
    RETURN false;
  END IF;

  -- paid_by is the debtor who recorded the settlement.
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_expense.trip_id, auth.uid(), 'settlement.rejected',
          jsonb_build_object('amount', v_expense.amount, 'currency', v_expense.currency,
                             'from_user', v_expense.paid_by));

  RETURN true;
END;
$$;
REVOKE EXECUTE ON FUNCTION reject_expense(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION reject_expense(uuid) TO authenticated;

-- Confirms or rejects a settlement waiting for me, and says what it is now:
-- {status: approved | rejected | gone, changed}. gone = deleted, or not mine to
-- answer. A confirmation made just now brings {actor, record, ledger} (0034).
CREATE OR REPLACE FUNCTION answer_settlement(p_expense_id uuid, p_accept boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_status text;
BEGIN
  IF p_accept IS NULL THEN RAISE EXCEPTION 'ANSWER_REQUIRED'; END IF;
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  SELECT s.approval_status INTO v_status
  FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
  WHERE s.expense_id = p_expense_id AND s.user_id = auth.uid() AND e.kind = 'settlement';

  IF v_status IS NULL THEN RETURN jsonb_build_object('status', 'gone', 'changed', false); END IF;
  IF v_status <> 'pending' THEN RETURN jsonb_build_object('status', v_status, 'changed', false); END IF;
  IF p_accept THEN
    RETURN jsonb_build_object('status', 'approved', 'changed', true) || coalesce(confirm_settlement(p_expense_id), '{}'::jsonb);
  END IF;
  PERFORM reject_expense(p_expense_id);
  RETURN jsonb_build_object('status', 'rejected', 'changed', true);
END;
$$;
REVOKE EXECUTE ON FUNCTION answer_settlement(uuid, boolean) FROM public, anon;
GRANT  EXECUTE ON FUNCTION answer_settlement(uuid, boolean) TO authenticated;

-- ============================================================
-- 4. One ledger per filled-in form
-- ============================================================

CREATE TABLE IF NOT EXISTS trip_requests (
  user_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  digest     text NOT NULL,
  -- No foreign key: the row outlives a deleted ledger, so that a request
  -- arriving late does not make it again.
  trip_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
ALTER TABLE trip_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON trip_requests FROM public, anon, authenticated, service_role;

-- create_trip; returns {status, trip_id}: created, already_done, changed (made
-- before with other content; nothing is written) or gone (made and deleted since).
CREATE OR REPLACE FUNCTION create_trip_once(
  p_request_id       uuid,
  p_name             text,
  p_exchange_rate    numeric,
  p_start_date       date,
  p_end_date         date,
  p_foreign_currency text,
  p_type             text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_request trip_requests%ROWTYPE;
  v_digest  text := md5(jsonb_build_array(p_name, p_exchange_rate, p_start_date, p_end_date, p_foreign_currency, p_type)::text);
  v_trip_id uuid;
BEGIN
  IF p_request_id IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'REQUEST_ID_REQUIRED'; END IF;
  -- There is no row to lock yet: the same form sent twice waits here.
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text || p_request_id::text, 35));

  SELECT * INTO v_request FROM trip_requests WHERE user_id = auth.uid() AND request_id = p_request_id;
  IF v_request.trip_id IS NOT NULL THEN
    RETURN jsonb_build_object('trip_id', v_request.trip_id, 'status', CASE
      WHEN NOT EXISTS (SELECT 1 FROM trips WHERE id = v_request.trip_id) THEN 'gone'
      WHEN v_request.digest = v_digest THEN 'already_done'
      ELSE 'changed' END);
  END IF;

  v_trip_id := create_trip(p_name, p_exchange_rate, p_start_date, p_end_date, p_foreign_currency, p_type);
  INSERT INTO trip_requests (user_id, request_id, digest, trip_id) VALUES (auth.uid(), p_request_id, v_digest, v_trip_id);
  RETURN jsonb_build_object('status', 'created', 'trip_id', v_trip_id);
END;
$$;
REVOKE EXECUTE ON FUNCTION create_trip_once(uuid, text, numeric, date, date, text, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_trip_once(uuid, text, numeric, date, date, text, text) TO authenticated;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';

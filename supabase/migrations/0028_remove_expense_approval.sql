-- supabase/migrations/0028_remove_expense_approval.sql
-- SHARE-APPROVAL-1: expenses no longer wait for anyone's approval. A new or
-- edited expense counts toward the balance at once.
--
-- Unchanged on purpose: settlements (kind = 'settlement') still need the
-- receiver's confirmation, and a confirmed one still cannot be deleted
-- (delete_expense, the expenses_delete policy and create_settlement are not
-- touched here).
--
-- expense_splits.approval_status stays: settlements use it, and a web client
-- from before this change reads it.
--
-- Safe to re-run. Rollback: supabase/rollback/0028_remove_expense_approval.sql

-- ============================================================
-- 1. RPCs first, so nothing can create a new pending expense while (2) runs.
-- (kept in sync with supabase/functions/expense_helpers.sql)
-- ============================================================

-- create / update: 0024's bodies, with ONLY the approval CASE replaced by
-- 'approved'.
CREATE OR REPLACE FUNCTION create_expense_with_splits(
  p_trip_id  uuid,
  p_title    text,
  p_amount   numeric,
  p_currency text,
  p_paid_by  uuid,
  p_paid_at  timestamptz,
  p_splits   jsonb,
  p_note     text DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense_id uuid;
  v_split      jsonb;
  v_split_sum  numeric := 0;
  v_foreign    text;
BEGIN
  IF p_paid_at IS NULL THEN
    RAISE EXCEPTION 'PAID_AT_REQUIRED';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = p_paid_by) THEN
    RAISE EXCEPTION 'PAID_BY_NOT_MEMBER';
  END IF;

  SELECT foreign_currency INTO v_foreign FROM trips WHERE id = p_trip_id;
  IF p_currency <> 'TWD' AND p_currency IS DISTINCT FROM v_foreign THEN
    RAISE EXCEPTION 'INVALID_CURRENCY';
  END IF;

  FOR v_split IN SELECT * FROM jsonb_array_elements(p_splits) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM trip_members
      WHERE trip_id = p_trip_id AND user_id = (v_split->>'user_id')::uuid
    ) THEN RAISE EXCEPTION 'SPLIT_USER_NOT_MEMBER'; END IF;

    v_split_sum := v_split_sum + (v_split->>'amount')::numeric;

    IF p_currency IN ('JPY','KRW','VND') AND (v_split->>'amount')::numeric != floor((v_split->>'amount')::numeric) THEN
      RAISE EXCEPTION 'SPLIT_NOT_INTEGER';
    END IF;
  END LOOP;

  IF v_split_sum != p_amount THEN RAISE EXCEPTION 'SPLIT_SUM_MISMATCH'; END IF;

  INSERT INTO expenses (trip_id, title, amount, currency, paid_by, paid_at, note, created_by)
  VALUES (p_trip_id, p_title, p_amount, p_currency, p_paid_by, p_paid_at, NULLIF(btrim(p_note), ''), auth.uid())
  RETURNING id INTO v_expense_id;

  -- Expenses count at once, nobody reviews them (0028).
  INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
  SELECT v_expense_id, (s->>'user_id')::uuid, (s->>'amount')::numeric, 'approved'
  FROM jsonb_array_elements(p_splits) s;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'expense.created',
          jsonb_build_object('title', p_title, 'amount', p_amount, 'currency', p_currency));

  RETURN v_expense_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION create_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) TO authenticated;

CREATE OR REPLACE FUNCTION update_expense_with_splits(
  p_expense_id uuid,
  p_title      text,
  p_amount     numeric,
  p_currency   text,
  p_paid_by    uuid,
  p_paid_at    timestamptz,
  p_splits     jsonb,
  p_note       text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old        expenses%ROWTYPE;
  v_note       text := NULLIF(btrim(p_note), '');
  v_split      jsonb;
  v_split_sum  numeric := 0;
  v_old_splits jsonb;
  v_new_splits jsonb;
  v_old_diff   jsonb := '{}'::jsonb;
  v_new_diff   jsonb := '{}'::jsonb;
  v_foreign    text;
BEGIN
  IF p_paid_at IS NULL THEN
    RAISE EXCEPTION 'PAID_AT_REQUIRED';
  END IF;

  -- Only the expense creator may edit (mirrors expenses_delete RLS policy)
  SELECT * INTO v_old FROM expenses
  WHERE id = p_expense_id AND created_by = auth.uid();
  IF v_old.id IS NULL THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

  -- Settlements are delete-and-re-record only; editing could reshape them
  -- into arbitrary multi-split expenses.
  IF v_old.kind = 'settlement' THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_EDITABLE';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_old.trip_id AND user_id = p_paid_by) THEN
    RAISE EXCEPTION 'PAID_BY_NOT_MEMBER';
  END IF;

  SELECT foreign_currency INTO v_foreign FROM trips WHERE id = v_old.trip_id;
  IF p_currency <> 'TWD' AND p_currency IS DISTINCT FROM v_foreign THEN
    RAISE EXCEPTION 'INVALID_CURRENCY';
  END IF;

  FOR v_split IN SELECT * FROM jsonb_array_elements(p_splits) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM trip_members
      WHERE trip_id = v_old.trip_id AND user_id = (v_split->>'user_id')::uuid
    ) THEN RAISE EXCEPTION 'SPLIT_USER_NOT_MEMBER'; END IF;

    v_split_sum := v_split_sum + (v_split->>'amount')::numeric;

    IF p_currency IN ('JPY','KRW','VND') AND (v_split->>'amount')::numeric != floor((v_split->>'amount')::numeric) THEN
      RAISE EXCEPTION 'SPLIT_NOT_INTEGER';
    END IF;
  END LOOP;

  IF v_split_sum != p_amount THEN RAISE EXCEPTION 'SPLIT_SUM_MISMATCH'; END IF;

  -- Diff: normalized (user_id-sorted) splits so reordering isn't a change.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', user_id, 'amount', amount) ORDER BY user_id), '[]'::jsonb)
  INTO v_old_splits
  FROM expense_splits WHERE expense_id = p_expense_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', (s->>'user_id')::uuid, 'amount', (s->>'amount')::numeric) ORDER BY (s->>'user_id')::uuid), '[]'::jsonb)
  INTO v_new_splits
  FROM jsonb_array_elements(p_splits) s;

  IF v_old.title IS DISTINCT FROM p_title THEN
    v_old_diff := v_old_diff || jsonb_build_object('title', v_old.title);
    v_new_diff := v_new_diff || jsonb_build_object('title', p_title);
  END IF;
  IF v_old.amount IS DISTINCT FROM p_amount OR v_old.currency IS DISTINCT FROM p_currency THEN
    v_old_diff := v_old_diff || jsonb_build_object('amount', v_old.amount, 'currency', v_old.currency);
    v_new_diff := v_new_diff || jsonb_build_object('amount', p_amount, 'currency', p_currency);
  END IF;
  IF v_old.paid_by IS DISTINCT FROM p_paid_by THEN
    v_old_diff := v_old_diff || jsonb_build_object('paid_by', v_old.paid_by);
    v_new_diff := v_new_diff || jsonb_build_object('paid_by', p_paid_by);
  END IF;
  IF v_old.paid_at IS DISTINCT FROM p_paid_at THEN
    v_old_diff := v_old_diff || jsonb_build_object('paid_at', v_old.paid_at);
    v_new_diff := v_new_diff || jsonb_build_object('paid_at', p_paid_at);
  END IF;
  IF v_old.note IS DISTINCT FROM v_note THEN
    v_old_diff := v_old_diff || jsonb_build_object('note', v_old.note);
    v_new_diff := v_new_diff || jsonb_build_object('note', v_note);
  END IF;
  IF v_old_splits IS DISTINCT FROM v_new_splits THEN
    v_old_diff := v_old_diff || jsonb_build_object('splits', v_old_splits);
    v_new_diff := v_new_diff || jsonb_build_object('splits', v_new_splits);
  END IF;

  UPDATE expenses
  SET title = p_title, amount = p_amount, currency = p_currency, paid_by = p_paid_by, paid_at = p_paid_at, note = v_note
  WHERE id = p_expense_id;

  -- Rebuilt splits count at once (0028). This is also how a legacy rejected
  -- expense gets back into the balance: its creator corrects and saves it.
  DELETE FROM expense_splits WHERE expense_id = p_expense_id;
  INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
  SELECT p_expense_id, (s->>'user_id')::uuid, (s->>'amount')::numeric, 'approved'
  FROM jsonb_array_elements(p_splits) s;

  IF v_old_diff != '{}'::jsonb THEN
    INSERT INTO activity_logs (trip_id, actor_id, action, details)
    VALUES (v_old.trip_id, auth.uid(), 'expense.updated',
            jsonb_build_object('title', p_title, 'old', v_old_diff, 'new', v_new_diff));
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION update_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION update_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) TO authenticated;

-- approve / reject / approve-all: 0017's bodies, limited to settlements.
CREATE OR REPLACE FUNCTION approve_expense(p_expense_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed int;
  v_all_approved boolean;
  v_expense expenses%ROWTYPE;
BEGIN
  -- Only settlements are confirmed (0028). A stale tab approving an expense
  -- has nothing left to do.
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id;
  IF v_expense.kind IS DISTINCT FROM 'settlement' THEN RETURN NULL; END IF;

  IF EXISTS (SELECT 1 FROM expense_splits WHERE expense_id = p_expense_id AND approval_status = 'rejected') THEN
    RAISE EXCEPTION 'EXPENSE_REJECTED';
  END IF;

  UPDATE expense_splits SET approval_status = 'approved'
  WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status <> 'approved';
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  IF v_changed = 0 THEN RETURN NULL; END IF;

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
  -- Only settlements can be rejected (0028). Refuse loudly: a stale tab must
  -- not take an expense out of the balance, nor believe that it did.
  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id;
  IF v_expense.kind IS DISTINCT FROM 'settlement' THEN
    RAISE EXCEPTION 'EXPENSE_APPROVAL_REMOVED';
  END IF;

  UPDATE expense_splits SET approval_status = 'rejected'
  WHERE expense_id = p_expense_id AND user_id = auth.uid() AND approval_status <> 'rejected';
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  IF v_changed = 0 THEN RETURN false; END IF;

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

CREATE OR REPLACE FUNCTION approve_all_pending()
RETURNS SETOF uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed uuid[];
BEGIN
  WITH changed AS (
    UPDATE expense_splits es SET approval_status = 'approved'
    WHERE es.user_id = auth.uid()
      AND es.approval_status = 'pending'
      AND EXISTS (SELECT 1 FROM expenses e WHERE e.id = es.expense_id AND e.kind = 'settlement')
      AND NOT EXISTS (
        SELECT 1 FROM expense_splits s2
        WHERE s2.expense_id = es.expense_id AND s2.approval_status = 'rejected'
      )
    RETURNING es.expense_id
  )
  SELECT array_agg(DISTINCT expense_id) INTO v_changed FROM changed;

  IF v_changed IS NULL THEN RETURN; END IF;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  SELECT e.trip_id, auth.uid(), 'settlement.confirmed',
         jsonb_build_object('amount', e.amount, 'currency', e.currency, 'from_user', e.paid_by)
  FROM expenses e
  WHERE e.id = ANY(v_changed);

  RETURN QUERY
  SELECT c.expense_id FROM unnest(v_changed) AS c(expense_id)
  WHERE (SELECT bool_and(approval_status = 'approved')
         FROM expense_splits WHERE expense_id = c.expense_id);
END;
$$;
REVOKE EXECUTE ON FUNCTION approve_all_pending() FROM public, anon;
GRANT  EXECUTE ON FUNCTION approve_all_pending() TO authenticated;

-- 0021's body, limited to settlements: the home-page badge.
CREATE OR REPLACE FUNCTION public.get_pending_review_count()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT count(*)::integer
  FROM expense_splits AS mine
  JOIN expenses AS e ON e.id = mine.expense_id AND e.kind = 'settlement'
  WHERE mine.user_id = auth.uid()
    AND mine.approval_status = 'pending'
    AND NOT EXISTS (
      SELECT 1
      FROM expense_splits AS sibling
      WHERE sibling.expense_id = mine.expense_id
        AND sibling.approval_status = 'rejected'
    );
$$;

REVOKE ALL ON FUNCTION public.get_pending_review_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_pending_review_count() TO authenticated;

-- ============================================================
-- 2. Existing data: back up every non-approved expense split, then count the
-- pending ones. One DO block = one atomic statement, whoever runs this file.
--  * pending  -> approved, unless the same expense also has a rejected split.
--  * rejected -> left alone. Someone refused it on purpose, so it stays out of
--    the balance until its creator edits (or deletes) it.
-- ============================================================

-- Ids and states only. No FK: the list must outlive deleted expenses.
CREATE TABLE IF NOT EXISTS expense_approval_backup_0028 (
  expense_id      uuid        NOT NULL,
  user_id         uuid        NOT NULL,
  amount          numeric     NOT NULL,
  approval_status text        NOT NULL,
  -- true = this migration changed the row to approved
  converted       boolean     NOT NULL,
  saved_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (expense_id, user_id)
);
ALTER TABLE expense_approval_backup_0028 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON expense_approval_backup_0028 FROM public, anon, authenticated;

DO $$
DECLARE
  v_saved     int;
  v_converted int;
BEGIN
  -- Wait for in-flight writers, hold new ones until the rows are converted.
  LOCK TABLE expense_splits IN SHARE ROW EXCLUSIVE MODE;

  INSERT INTO expense_approval_backup_0028 (expense_id, user_id, amount, approval_status, converted)
  SELECT s.expense_id, s.user_id, s.amount, s.approval_status,
         s.approval_status = 'pending' AND NOT EXISTS (
           SELECT 1 FROM expense_splits r
           WHERE r.expense_id = s.expense_id AND r.approval_status = 'rejected')
  FROM expense_splits s
  JOIN expenses e ON e.id = s.expense_id
  WHERE e.kind = 'expense' AND s.approval_status <> 'approved'
  ON CONFLICT (expense_id, user_id) DO UPDATE
    SET amount = EXCLUDED.amount, approval_status = EXCLUDED.approval_status,
        converted = EXCLUDED.converted, saved_at = EXCLUDED.saved_at;
  GET DIAGNOSTICS v_saved = ROW_COUNT;

  UPDATE expense_splits s SET approval_status = 'approved'
  FROM expenses e
  WHERE e.id = s.expense_id AND e.kind = 'expense' AND s.approval_status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM expense_splits r
      WHERE r.expense_id = s.expense_id AND r.approval_status = 'rejected');
  GET DIAGNOSTICS v_converted = ROW_COUNT;

  RAISE NOTICE '0028: % splits backed up, % pending splits now count', v_saved, v_converted;
END $$;

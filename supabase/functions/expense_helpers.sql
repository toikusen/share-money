-- supabase/functions/expense_helpers.sql

-- create_trip (0019: p_type + nullable currency pair; older signatures dropped in 0013/0019)
CREATE OR REPLACE FUNCTION create_trip(
  p_name             text,
  p_exchange_rate    numeric DEFAULT NULL,
  p_start_date       date    DEFAULT NULL,
  p_end_date         date    DEFAULT NULL,
  p_foreign_currency text    DEFAULT NULL,
  p_type             text    DEFAULT 'travel'
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_trip_id uuid;
BEGIN
  INSERT INTO trips (name, created_by, exchange_rate, start_date, end_date, foreign_currency, type)
  VALUES (p_name, auth.uid(), p_exchange_rate, p_start_date, p_end_date, p_foreign_currency, p_type)
  RETURNING id INTO v_trip_id;

  INSERT INTO trip_members (trip_id, user_id) VALUES (v_trip_id, auth.uid());

  INSERT INTO activity_logs (trip_id, actor_id, action)
  VALUES (v_trip_id, auth.uid(), 'trip.created');

  RETURN v_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION create_trip(text, numeric, date, date, text, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_trip(text, numeric, date, date, text, text) TO authenticated;

-- join_trip
CREATE OR REPLACE FUNCTION join_trip(p_invite_token uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_count   integer;
BEGIN
  -- Lock the trip before inserting (0029): the FK check would lock it after
  -- the insert, the reverse of a bind for the same account in another tab.
  SELECT id INTO v_trip_id FROM trips WHERE invite_token = p_invite_token FOR SHARE;
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;

  INSERT INTO trip_members (trip_id, user_id) VALUES (v_trip_id, auth.uid())
  ON CONFLICT (trip_id, user_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- Re-joining via the invite link is a no-op; only log first-time joins.
  IF v_count > 0 THEN
    INSERT INTO activity_logs (trip_id, actor_id, action)
    VALUES (v_trip_id, auth.uid(), 'member.joined');
  END IF;

  RETURN v_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION join_trip FROM public, anon;
GRANT  EXECUTE ON FUNCTION join_trip TO authenticated;

-- create_expense_with_splits
DROP FUNCTION IF EXISTS create_expense_with_splits(uuid, text, numeric, text, uuid, jsonb);
DROP FUNCTION IF EXISTS create_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb);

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

  -- Trip row first (0029): a bind waits for this, or this sees its result.
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR SHARE;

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

-- update_expense_with_splits
DROP FUNCTION IF EXISTS update_expense_with_splits(uuid, text, numeric, text, uuid, jsonb);
DROP FUNCTION IF EXISTS update_expense_with_splits(uuid, text, numeric, text, uuid, timestamptz, jsonb);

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

  -- Trip row first (0029); the expense is read after the lock, because a bind
  -- or unbind that just finished may have changed its payer or owner.
  PERFORM 1 FROM trips
  WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR SHARE;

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

-- update_trip_exchange_rate (0020: reject pure-TWD ledgers; FX on/off goes through update_trip_currency)
CREATE OR REPLACE FUNCTION update_trip_exchange_rate(p_trip_id uuid, p_rate numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old_rate numeric;
  v_foreign  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF p_rate IS NULL OR p_rate <= 0 THEN RAISE EXCEPTION 'INVALID_RATE'; END IF;

  SELECT exchange_rate, foreign_currency INTO v_old_rate, v_foreign
  FROM trips WHERE id = p_trip_id;
  IF v_foreign IS NULL THEN RAISE EXCEPTION 'NO_FOREIGN_CURRENCY'; END IF;
  IF v_old_rate = p_rate THEN RETURN; END IF;

  UPDATE trips SET exchange_rate = p_rate WHERE id = p_trip_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'trip.rate_updated',
          jsonb_build_object('old_rate', v_old_rate, 'new_rate', p_rate));
END;
$$;
REVOKE EXECUTE ON FUNCTION update_trip_exchange_rate FROM public, anon;
GRANT  EXECUTE ON FUNCTION update_trip_exchange_rate TO authenticated;

-- delete_expense
CREATE OR REPLACE FUNCTION delete_expense(p_expense_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense expenses%ROWTYPE;
  v_to_user uuid;
BEGIN
  -- Trip row first (0029); the expense is read after the lock, because a bind
  -- or unbind that just finished may have changed its payer or owner.
  PERFORM 1 FROM trips
  WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR SHARE;

  SELECT * INTO v_expense FROM expenses WHERE id = p_expense_id;
  -- Already gone (double-click, stale tab): deleting is idempotent.
  IF v_expense.id IS NULL THEN RETURN; END IF;
  -- Only the expense creator may delete (mirrors expenses_delete RLS policy)
  IF v_expense.created_by <> auth.uid() THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

  IF v_expense.kind = 'settlement' THEN
    -- A settlement has exactly one split: the receiver.
    SELECT user_id INTO v_to_user FROM expense_splits WHERE expense_id = p_expense_id LIMIT 1;

    -- A settlement confirmed by an account receiver is immutable history.
    -- With an offline party nobody else agreed to it, so it stays fixable.
    IF EXISTS (
      SELECT 1 FROM expense_splits
      WHERE expense_id = p_expense_id AND approval_status = 'approved'
    ) AND NOT is_offline_member(v_expense.paid_by) AND NOT is_offline_member(v_to_user)
    THEN RAISE EXCEPTION 'SETTLEMENT_CONFIRMED'; END IF;

    INSERT INTO activity_logs (trip_id, actor_id, action, details)
    VALUES (v_expense.trip_id, auth.uid(), 'settlement.deleted',
            jsonb_build_object('title', v_expense.title, 'amount', v_expense.amount,
                               'currency', v_expense.currency, 'to_user', v_to_user,
                               'from_user', v_expense.paid_by));
  ELSE
    INSERT INTO activity_logs (trip_id, actor_id, action, details)
    VALUES (v_expense.trip_id, auth.uid(), 'expense.deleted',
            jsonb_build_object('title', v_expense.title, 'amount', v_expense.amount, 'currency', v_expense.currency));
  END IF;

  DELETE FROM expenses WHERE id = p_expense_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION delete_expense(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION delete_expense(uuid) TO authenticated;

-- approve_expense: settlements only (0028); returns the id IFF this call confirmed it.
DROP FUNCTION IF EXISTS approve_expense(uuid);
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

-- reject_expense: settlements only (0028); true only when this call flipped it to rejected.
DROP FUNCTION IF EXISTS reject_expense(uuid);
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

-- approve_all_pending: settlements only (0028); returns the ids confirmed by this call.
-- The current web app no longer calls it; kept for older clients.
DROP FUNCTION IF EXISTS approve_all_pending();
CREATE OR REPLACE FUNCTION approve_all_pending()
RETURNS SETOF uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed uuid[];
  v_trips   uuid[];
BEGIN
  -- Trip rows first (0029). Only settlements in the locked trips are touched;
  -- one recorded in another trip meanwhile stays pending for the next call.
  SELECT array_agg(l.id) INTO v_trips FROM (
    SELECT t.id FROM trips t
    WHERE t.id IN (SELECT e.trip_id FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
                   WHERE e.kind = 'settlement' AND s.user_id = auth.uid() AND s.approval_status = 'pending')
    ORDER BY t.id FOR SHARE
  ) l;

  WITH changed AS (
    UPDATE expense_splits es SET approval_status = 'approved'
    WHERE es.user_id = auth.uid()
      AND es.approval_status = 'pending'
      AND EXISTS (SELECT 1 FROM expenses e WHERE e.id = es.expense_id AND e.kind = 'settlement'
                    AND e.trip_id = ANY(v_trips))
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

-- create_settlement (0024: p_from_user for offline payers)
DROP FUNCTION IF EXISTS create_settlement(uuid, uuid, numeric, text, timestamptz);
CREATE OR REPLACE FUNCTION create_settlement(
  p_trip_id   uuid,
  p_to_user   uuid,
  p_amount    numeric,
  p_currency  text,
  p_paid_at   timestamptz,
  p_from_user uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense_id uuid;
  v_foreign    text;
  v_from       uuid := coalesce(p_from_user, auth.uid());
BEGIN
  IF p_paid_at IS NULL THEN
    RAISE EXCEPTION 'PAID_AT_REQUIRED';
  END IF;

  -- numeric accepts 'NaN' and NaN > 0 is TRUE in PostgreSQL, so the table
  -- CHECK (amount > 0) does not stop it — reject explicitly.
  IF p_amount = 'NaN'::numeric OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  IF p_to_user = v_from THEN
    RAISE EXCEPTION 'SETTLE_SELF';
  END IF;

  -- Trip row first (0029): a bind waits for this, or this sees its result.
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR SHARE;

  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = p_to_user) THEN
    RAISE EXCEPTION 'SPLIT_USER_NOT_MEMBER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = v_from) THEN
    RAISE EXCEPTION 'PAID_BY_NOT_MEMBER';
  END IF;

  IF is_offline_member(v_from) AND is_offline_member(p_to_user) THEN
    RAISE EXCEPTION 'SETTLE_OFFLINE_BOTH';
  END IF;
  -- Someone else's account can't be made to "pay": only an offline payer may
  -- be recorded on their behalf, and only towards the caller.
  IF v_from <> auth.uid() AND (NOT is_offline_member(v_from) OR p_to_user <> auth.uid()) THEN
    RAISE EXCEPTION 'SETTLE_NOT_PARTY';
  END IF;

  SELECT foreign_currency INTO v_foreign FROM trips WHERE id = p_trip_id;
  IF p_currency <> 'TWD' AND p_currency IS DISTINCT FROM v_foreign THEN
    RAISE EXCEPTION 'INVALID_CURRENCY';
  END IF;
  IF p_currency IN ('JPY','KRW','VND') AND p_amount != floor(p_amount) THEN
    RAISE EXCEPTION 'SPLIT_NOT_INTEGER';
  END IF;

  INSERT INTO expenses (trip_id, title, amount, currency, paid_by, paid_at, created_by, kind)
  VALUES (p_trip_id, '還款', p_amount, p_currency, v_from, p_paid_at, auth.uid(), 'settlement')
  RETURNING id INTO v_expense_id;

  -- An account receiver must confirm before the settlement counts.
  INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
  VALUES (v_expense_id, p_to_user, p_amount,
          CASE WHEN p_to_user = auth.uid() OR is_offline_member(p_to_user)
               THEN 'approved' ELSE 'pending' END);

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'settlement.created',
          jsonb_build_object('amount', p_amount, 'currency', p_currency,
                             'to_user', p_to_user, 'from_user', v_from));

  RETURN v_expense_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION create_settlement(uuid, uuid, numeric, text, timestamptz, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_settlement(uuid, uuid, numeric, text, timestamptz, uuid) TO authenticated;

-- ============================================================
-- Offline members (0023, SHARE-001a)
-- is_offline_member — SECURITY DEFINER since 0027: answers from the data, not
-- from what profiles_select lets the caller read.
-- ============================================================

CREATE OR REPLACE FUNCTION is_offline_member(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM profiles WHERE id = p_user_id AND offline_trip_id IS NOT NULL);
$$;
REVOKE EXECUTE ON FUNCTION is_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION is_offline_member(uuid) TO authenticated;

-- ============================================================
-- Shared name check for add / rename. Caller holds the trip row lock.
-- Returns the trimmed name; raises INVALID_NAME / DUPLICATE_NAME.
-- p_except: the member being renamed (its own current name is not a clash).
-- Known gap (by design): a real user renaming themselves later can still clash.
-- ============================================================

CREATE OR REPLACE FUNCTION offline_member_name(p_trip_id uuid, p_name text, p_except uuid)
RETURNS text LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE v_name text := btrim(coalesce(p_name, ''));
BEGIN
  IF char_length(v_name) NOT BETWEEN 1 AND 20 THEN RAISE EXCEPTION 'INVALID_NAME'; END IF;
  IF EXISTS (
    SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
    WHERE tm.trip_id = p_trip_id
      AND p.id IS DISTINCT FROM p_except
      AND lower(btrim(p.display_name)) = lower(v_name)
  ) THEN RAISE EXCEPTION 'DUPLICATE_NAME'; END IF;
  RETURN v_name;
END;
$$;
REVOKE EXECUTE ON FUNCTION offline_member_name(uuid, text, uuid) FROM public, anon, authenticated;

-- ============================================================
-- add_offline_member — any trip member (owner decision 8-1).
-- ============================================================

CREATE OR REPLACE FUNCTION add_offline_member(p_trip_id uuid, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_id   uuid := gen_random_uuid();
BEGIN
  -- Serialize adds/renames per trip so the duplicate and cap checks can't race.
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR UPDATE;

  IF NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = p_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  v_name := offline_member_name(p_trip_id, p_name, NULL);

  IF (SELECT count(*) FROM profiles WHERE offline_trip_id = p_trip_id) >= 20 THEN
    RAISE EXCEPTION 'TOO_MANY_OFFLINE';
  END IF;

  INSERT INTO profiles (id, display_name, offline_trip_id) VALUES (v_id, v_name, p_trip_id);
  INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, v_id);

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.added_offline',
          jsonb_build_object('offline_id', v_id, 'name', v_name));

  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION add_offline_member(uuid, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION add_offline_member(uuid, text) TO authenticated;

-- ============================================================
-- rename_offline_member — any trip member.
-- ============================================================

CREATE OR REPLACE FUNCTION rename_offline_member(p_offline_id uuid, p_name text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id  uuid;
  v_old_name text;
  v_name     text;
BEGIN
  -- Trip row first, then read (0029): the member may just have been bound.
  PERFORM 1 FROM trips
  WHERE id = (SELECT offline_trip_id FROM profiles WHERE id = p_offline_id) FOR UPDATE;

  SELECT offline_trip_id, display_name INTO v_trip_id, v_old_name
  FROM profiles WHERE id = p_offline_id;
  -- Same answer for "no such member" and "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  v_name := offline_member_name(v_trip_id, p_name, p_offline_id);
  IF v_name = v_old_name THEN RETURN; END IF;

  UPDATE profiles SET display_name = v_name WHERE id = p_offline_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_trip_id, auth.uid(), 'member.renamed_offline',
          jsonb_build_object('offline_id', p_offline_id, 'old_name', v_old_name, 'name', v_name));
END;
$$;
REVOKE EXECUTE ON FUNCTION rename_offline_member(uuid, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION rename_offline_member(uuid, text) TO authenticated;

-- ============================================================
-- remove_offline_member — any trip member (0027); refused while any expense
-- (paid_by or split) references the member, so balances never shift silently.
-- Error carries the count: 'MEMBER_HAS_EXPENSES:<n>'.
-- ============================================================

CREATE OR REPLACE FUNCTION remove_offline_member(p_offline_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_name    text;
  v_count   int;
BEGIN
  -- Trip row first (0029), the same order as a bind; it also makes a
  -- concurrent expense naming this member finish before the count below.
  PERFORM 1 FROM trips
  WHERE id = (SELECT offline_trip_id FROM profiles WHERE id = p_offline_id) FOR UPDATE;

  SELECT offline_trip_id, display_name INTO v_trip_id, v_name
  FROM profiles WHERE id = p_offline_id FOR UPDATE;
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;

  SELECT count(*) INTO v_count FROM expenses e
  WHERE e.trip_id = v_trip_id
    AND (e.paid_by = p_offline_id
         OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p_offline_id));
  IF v_count > 0 THEN RAISE EXCEPTION 'MEMBER_HAS_EXPENSES:%', v_count; END IF;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (v_trip_id, auth.uid(), 'member.removed_offline',
          jsonb_build_object('offline_id', p_offline_id, 'name', v_name));

  DELETE FROM trip_members WHERE trip_id = v_trip_id AND user_id = p_offline_id;
  DELETE FROM profiles WHERE id = p_offline_id;  -- member_claims cascades
END;
$$;
REVOKE EXECUTE ON FUNCTION remove_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION remove_offline_member(uuid) TO authenticated;

-- ---- SHARE-001d (0025): claim links / binding ----
REVOKE ALL ON member_claims, member_bindings FROM public, anon, authenticated;

-- ============================================================
-- create_member_claim — trip creator only (owner decision 8-2).
-- Re-issuing replaces the token, so the previous link dies.
-- ============================================================

CREATE OR REPLACE FUNCTION create_member_claim(p_offline_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_id uuid;
  v_token   uuid := gen_random_uuid();
BEGIN
  -- Trip row first (0029), the same order as a bind.
  PERFORM 1 FROM trips
  WHERE id = (SELECT offline_trip_id FROM profiles WHERE id = p_offline_id) FOR SHARE;

  -- Then the caller's profile (0032): deleting their account waits for this
  -- link and removes it, or is seen by the check below.
  PERFORM 1 FROM profiles WHERE id = auth.uid() FOR SHARE;

  SELECT offline_trip_id INTO v_trip_id FROM profiles WHERE id = p_offline_id;
  -- Same answer for "no such member" and "not your trip": don't leak existence.
  IF v_trip_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members WHERE trip_id = v_trip_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT can_manage_members(v_trip_id) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;

  INSERT INTO member_claims (offline_id, token, created_by, expires_at)
  VALUES (p_offline_id, v_token, auth.uid(), now() + interval '7 days')  -- owner decision 8-4
  ON CONFLICT (offline_id) DO UPDATE
    SET token = EXCLUDED.token, created_by = EXCLUDED.created_by, expires_at = EXCLUDED.expires_at;

  RETURN v_token;
END;
$$;
REVOKE EXECUTE ON FUNCTION create_member_claim(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_member_claim(uuid) TO authenticated;

-- ============================================================
-- peek_member_claim — read-only preview for /claim/[token].
-- Never returns the trip id or any ledger content: only the trip name,
-- the member name, how many expenses move, and the caller's current
-- name in the trip (NULL = not a member yet → join; else → merge).
-- ============================================================

CREATE OR REPLACE FUNCTION peek_member_claim(p_token uuid)
RETURNS TABLE (trip_name text, member_name text, expense_count int, current_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_offline uuid;
  v_trip_id uuid;
BEGIN
  SELECT c.offline_id, p.offline_trip_id INTO v_offline, v_trip_id
  FROM member_claims c JOIN profiles p ON p.id = c.offline_id
  WHERE c.token = p_token AND c.expires_at > now();
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

  RETURN QUERY
  SELECT t.name,
         (SELECT display_name FROM profiles WHERE id = v_offline),
         (SELECT count(*)::int FROM expenses e
          WHERE e.trip_id = v_trip_id
            AND (e.paid_by = v_offline
                 OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = v_offline))),
         (SELECT p.display_name FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
          WHERE tm.trip_id = v_trip_id AND tm.user_id = auth.uid())
  FROM trips t WHERE t.id = v_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION peek_member_claim(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION peek_member_claim(uuid) TO authenticated;

-- ============================================================
-- bind_offline_member — design 4.3, internal: the one place that turns an
-- offline member into an account. Callers decide who may do it
-- (claim_offline_member, join_trip_as); no client role can execute it.
-- Rewrites every reference to the placeholder id inside its trip to the
-- account. Approval states are kept (owner decision 8-5). Merged self-
-- settlements are left as-is (8-8): they net to 0.
-- Lock order: trip, placeholder profile, expenses by id, splits.
-- ============================================================

CREATE OR REPLACE FUNCTION bind_offline_member(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  OUT o_name   text,
  OUT o_merged boolean
) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- 1. trip first; every ledger write takes it FOR SHARE, so none is in flight
  PERFORM 1 FROM trips t WHERE t.id = p_trip_id FOR UPDATE;

  -- 2. placeholder still offline and still in this trip
  SELECT p.display_name INTO o_name
  FROM profiles p WHERE p.id = p_offline_id AND p.offline_trip_id = p_trip_id FOR UPDATE;
  IF o_name IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND';
  END IF;

  -- 3. a live account (placeholders can't sign in, but don't rely on it)
  IF NOT EXISTS (SELECT 1 FROM profiles p
                 WHERE p.id = p_user_id AND p.deleted_at IS NULL AND p.offline_trip_id IS NULL) THEN
    RAISE EXCEPTION 'INVALID_ACCOUNT';
  END IF;

  -- 4. one account binds at most one member per trip
  IF EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND_ANOTHER';
  END IF;

  -- 5.
  o_merged := EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id);

  -- 6. rewrite references, this trip only. Expenses are locked up front: a
  --    direct DELETE (expenses_delete policy) locks the expense, then its splits.
  PERFORM 1 FROM expenses e WHERE e.trip_id = p_trip_id ORDER BY e.id FOR UPDATE;
  UPDATE expenses e SET paid_by = p_user_id WHERE e.trip_id = p_trip_id AND e.paid_by = p_offline_id;

  -- merge: fold the placeholder's share into the account's row on the same
  -- expense (the account's approval state wins), then drop the placeholder row
  UPDATE expense_splits u SET amount = u.amount + o.amount
  FROM expense_splits o JOIN expenses e ON e.id = o.expense_id
  WHERE e.trip_id = p_trip_id AND o.user_id = p_offline_id
    AND u.expense_id = o.expense_id AND u.user_id = p_user_id;
  DELETE FROM expense_splits o USING expenses e
  WHERE e.id = o.expense_id AND e.trip_id = p_trip_id AND o.user_id = p_offline_id
    AND EXISTS (SELECT 1 FROM expense_splits u WHERE u.expense_id = o.expense_id AND u.user_id = p_user_id);
  UPDATE expense_splits o SET user_id = p_user_id FROM expenses e
  WHERE e.id = o.expense_id AND e.trip_id = p_trip_id AND o.user_id = p_offline_id;

  -- ponytail: uuids can't collide with other text, so a plain text replace
  -- covers every details key (to_user, from_user, paid_by, splits[].user_id…)
  UPDATE activity_logs a SET details = replace(a.details::text, p_offline_id::text, p_user_id::text)::jsonb
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_offline_id::text || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  IF NOT o_merged THEN
    INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, p_user_id);

    -- Undo snapshots of merges in this trip follow the new id (0030): for them
    -- this is a plain rename, not an edit.
    UPDATE member_merge_rows r
    SET before = replace(r.before::text, p_offline_id::text, p_user_id::text)::jsonb,
        after  = replace(r.after::text,  p_offline_id::text, p_user_id::text)::jsonb
    FROM member_merges m
    WHERE m.id = r.merge_id AND m.trip_id = p_trip_id AND m.undone_at IS NULL
      AND (r.before::text LIKE '%' || p_offline_id || '%' OR r.after::text LIKE '%' || p_offline_id || '%');
  END IF;
  DELETE FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id;

  -- 7.
  INSERT INTO member_bindings (trip_id, offline_id, user_id, offline_name, merged_existing)
  VALUES (p_trip_id, p_offline_id, p_user_id, o_name, o_merged);
  DELETE FROM member_claims c WHERE c.offline_id = p_offline_id;

  -- 8. keep the row (unbind restores the same id); clearing the flag also
  --    ends offline auto-approval for it
  UPDATE profiles p SET offline_trip_id = NULL WHERE p.id = p_offline_id;

  -- 9.
  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.bound',
          jsonb_build_object('offline_name', o_name, 'user_id', p_user_id, 'merged', o_merged));
END;
$$;
REVOKE EXECUTE ON FUNCTION bind_offline_member(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- claim_offline_member — the exclusive link: whoever holds the token binds.
-- Refused for someone who is already a member (0030): MERGE_NOT_OWNER.
-- ============================================================

CREATE OR REPLACE FUNCTION claim_offline_member(p_token uuid)
RETURNS TABLE (trip_id uuid, offline_name text, merged boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user    uuid := auth.uid();
  v_offline uuid;
  v_trip_id uuid;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;

  -- Trip row first (0029), then the token.
  SELECT p.offline_trip_id INTO v_trip_id
  FROM member_claims c JOIN profiles p ON p.id = c.offline_id
  WHERE c.token = p_token AND c.expires_at > now();
  PERFORM 1 FROM trips t WHERE t.id = v_trip_id FOR UPDATE;

  -- token: one-time, unexpired. A second concurrent claimer waited for the
  -- trip above and finds the row gone → INVALID_CLAIM.
  SELECT c.offline_id INTO v_offline FROM member_claims c
  WHERE c.token = p_token AND c.expires_at > now() FOR UPDATE;
  IF v_offline IS NULL THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;

  -- Already a member: merging changes other people's shares, so only the trip
  -- creator does it, after a preview (0030, merge_offline_member). The link
  -- stays valid. Someone bound to another member gets ALREADY_BOUND_ANOTHER below.
  IF EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_user)
     AND NOT EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = v_trip_id AND b.user_id = v_user) THEN
    RAISE EXCEPTION 'MERGE_NOT_OWNER';
  END IF;

  RETURN QUERY SELECT v_trip_id, b.o_name, b.o_merged
  FROM bind_offline_member(v_trip_id, v_offline, v_user) b;
END;
$$;
REVOKE EXECUTE ON FUNCTION claim_offline_member(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION claim_offline_member(uuid) TO authenticated;

-- ============================================================
-- peek_trip_invite (0029) — 「你是裡面的哪一位？」 for /join/[token].
-- Only for holders of the invite token. Names and record counts, never
-- amounts or the trip id. No rows = nothing to ask: the trip has no offline
-- members, or the caller is already a member.
-- ============================================================

CREATE OR REPLACE FUNCTION peek_trip_invite(p_invite_token uuid)
RETURNS TABLE (offline_id uuid, member_name text, expense_count int)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_trip_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;
  SELECT t.id INTO v_trip_id FROM trips t WHERE t.invite_token = p_invite_token;
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;

  RETURN QUERY
  SELECT p.id, p.display_name,
         (SELECT count(*)::int FROM expenses e
          WHERE e.trip_id = v_trip_id
            AND (e.paid_by = p.id
                 OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p.id)))
  FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
  WHERE tm.trip_id = v_trip_id AND p.offline_trip_id = v_trip_id
    AND NOT EXISTS (SELECT 1 FROM trip_members me WHERE me.trip_id = v_trip_id AND me.user_id = auth.uid())
  ORDER BY tm.joined_at, p.display_name;
END;
$$;
REVOKE EXECUTE ON FUNCTION peek_trip_invite(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION peek_trip_invite(uuid) TO authenticated;

-- ============================================================
-- join_trip_as (0029) — join with the invite link AND take over one offline
-- member, in one transaction. Only for people who are not members yet, so
-- nobody else's balance can move and unbind_member can undo it; merging an
-- existing member stays with the trip creator.
-- ============================================================

CREATE OR REPLACE FUNCTION join_trip_as(p_invite_token uuid, p_offline_id uuid)
RETURNS TABLE (trip_id uuid, offline_name text, already_done boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user    uuid := auth.uid();
  v_trip_id uuid;
  v_name    text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'NOT_AUTHENTICATED'; END IF;

  SELECT t.id INTO v_trip_id FROM trips t WHERE t.invite_token = p_invite_token FOR UPDATE;
  IF v_trip_id IS NULL THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;

  -- Double click / retry after a lost response: same answer, nothing changes.
  SELECT b.offline_name INTO v_name FROM member_bindings b
  WHERE b.trip_id = v_trip_id AND b.user_id = v_user AND b.offline_id = p_offline_id;
  IF v_name IS NOT NULL THEN
    RETURN QUERY SELECT v_trip_id, v_name, true;
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = v_trip_id AND tm.user_id = v_user) THEN
    RAISE EXCEPTION 'ALREADY_MEMBER';
  END IF;

  -- One answer for taken, deleted, unknown, a real account and another trip's
  -- member: don't leak which.
  SELECT p.display_name INTO v_name FROM profiles p
  WHERE p.id = p_offline_id AND p.offline_trip_id = v_trip_id;
  IF v_name IS NULL THEN RAISE EXCEPTION 'MEMBER_UNAVAILABLE'; END IF;

  -- The creator undid this very pick: only their exclusive link reopens it,
  -- otherwise the invite link would make every undo pointless.
  -- (Logs from before 0029 have no offline_id; match those by name.)
  IF EXISTS (SELECT 1 FROM activity_logs a
             WHERE a.trip_id = v_trip_id AND a.action = 'member.unbound'
               AND a.details->>'user_id' = v_user::text
               AND CASE WHEN a.details ? 'offline_id' THEN a.details->>'offline_id' = p_offline_id::text
                        ELSE a.details->>'offline_name' = v_name END) THEN
    RAISE EXCEPTION 'REBIND_BLOCKED';
  END IF;

  RETURN QUERY SELECT v_trip_id, b.o_name, false
  FROM bind_offline_member(v_trip_id, p_offline_id, v_user) b;
END;
$$;
REVOKE EXECUTE ON FUNCTION join_trip_as(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION join_trip_as(uuid, uuid) TO authenticated;

-- ---- SHARE-001f (0026): unbind ----
CREATE OR REPLACE FUNCTION trip_member_bindings(p_trip_id uuid)
RETURNS TABLE (user_id uuid, offline_name text, merged boolean, can_undo boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT can_manage_members(p_trip_id) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;
  RETURN QUERY SELECT b.user_id, b.offline_name, b.merged_existing,
    -- merges from before 0030 saved nothing to undo them with
    NOT b.merged_existing OR EXISTS (SELECT 1 FROM member_merges m
      WHERE m.trip_id = b.trip_id AND m.user_id = b.user_id AND m.offline_id = b.offline_id AND m.undone_at IS NULL)
  FROM member_bindings b WHERE b.trip_id = p_trip_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION trip_member_bindings(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION trip_member_bindings(uuid) TO authenticated;

-- ============================================================
-- unbind_member
-- Moves every reference the account holds in this trip back to the
-- placeholder id. Expenses the account created are handed to the trip
-- creator: update_expense_with_splits / delete_expense / expenses_delete
-- only check created_by, not membership, so leaving them would let the
-- removed account keep editing. Its pending splits become 'approved': the
-- placeholder can't review, so they would otherwise be stuck forever (same
-- rule as 001b / 8-6: offline splits are auto-approved). Rejected splits stay
-- rejected: that dispute is real history, and the creator fixes it by editing
-- (or, for a settlement, deleting — allowed with an offline party).
-- activity_logs.actor_id is history and is left alone.
-- ============================================================

CREATE OR REPLACE FUNCTION unbind_member(p_trip_id uuid, p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_b     member_bindings%ROWTYPE;
  v_m     member_merges%ROWTYPE;
  v_later text;
  v_ids   uuid[];
  v_undo  jsonb;
BEGIN
  SELECT t.created_by INTO v_owner FROM trips t WHERE t.id = p_trip_id FOR UPDATE;
  IF v_owner IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT can_manage_members(p_trip_id) THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;

  SELECT * INTO v_b FROM member_bindings b
  WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id FOR UPDATE;
  IF v_b.user_id IS NULL THEN RAISE EXCEPTION 'NOT_BOUND'; END IF;
  -- The creator is always a member before any bind, so their own binding is
  -- always a merge, and undoing a merge never removes the account.
  -- A merge goes back row by row from what merge_offline_member saved (0030).
  IF v_b.merged_existing THEN
    SELECT * INTO v_m FROM member_merges m
    WHERE m.trip_id = p_trip_id AND m.user_id = p_user_id AND m.offline_id = v_b.offline_id AND m.undone_at IS NULL;
    -- merged before 0030: nothing was saved
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'MERGED_BINDING'; END IF;

    -- A later merge rewrote some of the same rows: newest first, or this one
    -- would take them for edited and leave them behind.
    SELECT b.offline_name INTO v_later
    FROM member_merges m JOIN member_bindings b ON b.trip_id = m.trip_id AND b.offline_id = m.offline_id
    WHERE m.trip_id = p_trip_id AND m.id > v_m.id AND m.undone_at IS NULL
      AND EXISTS (SELECT 1 FROM member_merge_rows a JOIN member_merge_rows z ON z.kind = a.kind AND z.row_id = a.row_id
                  WHERE a.merge_id = v_m.id AND z.merge_id = m.id)
    ORDER BY m.id DESC LIMIT 1;
    IF v_later IS NOT NULL THEN RAISE EXCEPTION 'UNDO_LATER_MERGE_FIRST:%', v_later; END IF;

    PERFORM lock_trip_expenses(p_trip_id);

    UPDATE profiles p SET offline_trip_id = p_trip_id, display_name = v_b.offline_name
    WHERE p.id = v_b.offline_id;
    INSERT INTO trip_members (trip_id, user_id, joined_at) VALUES (p_trip_id, v_b.offline_id, v_m.offline_joined_at);

    -- Untouched since the merge → back to before. Edited → left alone and
    -- reported. Deleted → skipped. Recorded later → stays with the account.
    SELECT coalesce(array_agg(r.row_id), '{}') INTO v_ids FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.after = merge_expense_state(r.row_id);
    SELECT jsonb_build_object(
      'restored', cardinality(v_ids),
      'changed', coalesce(jsonb_agg(jsonb_build_object('expense_id', e.id, 'title', e.title) ORDER BY e.paid_at, e.id)
                          FILTER (WHERE e.id <> ALL (v_ids)), '[]'::jsonb),
      'deleted', count(*) FILTER (WHERE e.id IS NULL))
    INTO v_undo
    FROM member_merge_rows r LEFT JOIN expenses e ON e.id = r.row_id
    WHERE r.merge_id = v_m.id AND r.kind = 'expense';

    UPDATE expenses e SET paid_by = (r.before->>'paid_by')::uuid
    FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.row_id = e.id AND e.id = ANY (v_ids);
    DELETE FROM expense_splits s WHERE s.expense_id = ANY (v_ids);
    INSERT INTO expense_splits (expense_id, user_id, amount, approval_status)
    SELECT r.row_id, x.key::uuid, (x.value->>'amount')::numeric, x.value->>'status'
    FROM member_merge_rows r CROSS JOIN LATERAL jsonb_each(r.before->'splits') x
    WHERE r.merge_id = v_m.id AND r.kind = 'expense' AND r.row_id = ANY (v_ids);
    UPDATE activity_logs a SET details = r.before
    FROM member_merge_rows r
    WHERE r.merge_id = v_m.id AND r.kind = 'log' AND r.row_id = a.id AND a.details = r.after;

    DELETE FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id;
    UPDATE member_merges m SET undone_at = now() WHERE m.id = v_m.id;

    INSERT INTO activity_logs (trip_id, actor_id, action, details)
    VALUES (p_trip_id, auth.uid(), 'member.unbound',
            jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id,
                               'offline_id', v_b.offline_id, 'merged', true) || v_undo);
    RETURN jsonb_build_object('merged', true) || v_undo;
  END IF;

  -- Releasing an account removes it from the trip. A manager (0032) may not use
  -- that to get around what only the creator or the account itself decides.
  -- The trip lock above keeps all three answers true until we are done: new
  -- repayments and set_trip_manager wait for it, and the creator's profile is
  -- locked here against an account deletion.
  IF v_owner <> auth.uid() THEN
    PERFORM 1 FROM profiles p WHERE p.id = v_owner AND p.deleted_at IS NULL FOR SHARE;
    -- the account's expenses would go to someone who can never edit them
    IF NOT FOUND THEN RAISE EXCEPTION 'OWNER_GONE'; END IF;
    IF p_user_id <> auth.uid() AND EXISTS (SELECT 1 FROM trip_members tm
         WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id AND tm.is_manager) THEN
      RAISE EXCEPTION 'TARGET_IS_MANAGER';
    END IF;
    -- the approval below would confirm repayments the account never confirmed
    IF EXISTS (SELECT 1 FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
               WHERE e.trip_id = p_trip_id AND e.kind = 'settlement'
                 AND s.user_id = p_user_id AND s.approval_status = 'pending') THEN
      RAISE EXCEPTION 'TARGET_HAS_PENDING';
    END IF;
  END IF;

  UPDATE expenses e SET paid_by = v_b.offline_id
  WHERE e.trip_id = p_trip_id AND e.paid_by = p_user_id;
  UPDATE expenses e SET created_by = v_owner
  WHERE e.trip_id = p_trip_id AND e.created_by = p_user_id;
  UPDATE expense_splits s SET user_id = v_b.offline_id,
    approval_status = CASE WHEN s.approval_status = 'rejected' THEN 'rejected' ELSE 'approved' END
  FROM expenses e
  WHERE e.id = s.expense_id AND e.trip_id = p_trip_id AND s.user_id = p_user_id;

  UPDATE activity_logs a SET details = replace(a.details::text, p_user_id::text, v_b.offline_id::text)::jsonb
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_user_id::text || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound', 'member.manager_added', 'member.manager_removed');

  -- Undo snapshots of merges in this trip follow the new id (0030): for them
  -- this is a plain rename, not an edit.
  UPDATE member_merge_rows r
  SET before = replace(r.before::text, p_user_id::text, v_b.offline_id::text)::jsonb,
      after  = replace(r.after::text,  p_user_id::text, v_b.offline_id::text)::jsonb
  FROM member_merges m
  WHERE m.id = r.merge_id AND m.trip_id = p_trip_id AND m.undone_at IS NULL
    AND (r.before::text LIKE '%' || p_user_id || '%' OR r.after::text LIKE '%' || p_user_id || '%');

  -- display_name can't drift while bound (rename needs the offline flag,
  -- profiles_update needs auth.uid() = id); restoring it is belt and braces.
  UPDATE profiles p SET offline_trip_id = p_trip_id, display_name = v_b.offline_name
  WHERE p.id = v_b.offline_id;
  INSERT INTO trip_members (trip_id, user_id) VALUES (p_trip_id, v_b.offline_id);
  DELETE FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id;
  DELETE FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), 'member.unbound',
          jsonb_build_object('offline_name', v_b.offline_name, 'user_id', p_user_id,
                             'offline_id', v_b.offline_id));
  RETURN jsonb_build_object('merged', false);
END;
$$;
REVOKE EXECUTE ON FUNCTION unbind_member(uuid, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION unbind_member(uuid, uuid) TO authenticated;

-- ---- SHARE-MERGE-3 (0030): merge an existing member, undoable ----
-- ============================================================
-- equal_split — splitEqually() in src/lib/utils/currency.ts, to the cent: the
-- first amount carries the whole remainder. float8 on purpose. The form
-- computes in doubles, so 17.40 / 4 is 4.38 + 3 x 4.34; exact arithmetic would
-- call that a custom split. Both sides are tested against
-- supabase/tests/equal_split_cases.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION equal_split(p_total numeric, p_count int, p_currency text)
RETURNS numeric[] LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  SELECT ARRAY[p_total - b.base * (p_count - 1)] || array_fill(b.base, ARRAY[p_count - 1])
  FROM (SELECT CASE WHEN p_currency IN ('JPY','KRW','VND')
                    THEN floor(p_total::float8 / p_count)::numeric
                    ELSE floor((p_total::float8 / p_count) * 100)::numeric / 100 END AS base
        WHERE p_count > 0) b;
$$;
REVOKE EXECUTE ON FUNCTION equal_split(numeric, int, text) FROM public, anon, authenticated, service_role;

-- What a merge changes on an expense, and what undo compares and puts back.
-- Title, note, date and creator are not in it: editing only those does not
-- stop an undo, and an undo does not touch them. NULL = the expense is gone.
CREATE OR REPLACE FUNCTION merge_expense_state(p_expense_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object('paid_by', e.paid_by, 'amount', e.amount, 'currency', e.currency,
    'splits', (SELECT coalesce(jsonb_object_agg(s.user_id, jsonb_build_object('amount', s.amount, 'status', s.approval_status)), '{}'::jsonb)
               FROM expense_splits s WHERE s.expense_id = e.id))
  FROM expenses e WHERE e.id = p_expense_id;
$$;
REVOKE EXECUTE ON FUNCTION merge_expense_state(uuid) FROM public, anon, authenticated, service_role;

-- Call with the trip row already locked. A direct DELETE (expenses_delete
-- policy) does not lock the trip; after this it can't change what we read. One
-- that deletes many rows can deadlock with it: then nothing here has happened.
CREATE OR REPLACE FUNCTION lock_trip_expenses(p_trip_id uuid)
RETURNS void LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM expenses e WHERE e.trip_id = p_trip_id ORDER BY e.id FOR UPDATE;
EXCEPTION WHEN deadlock_detected THEN
  RAISE EXCEPTION 'TRY_AGAIN';
END;
$$;
REVOKE EXECUTE ON FUNCTION lock_trip_expenses(uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- merge_shares — every expense where BOTH have a share, one row per person,
-- with the two ways to merge it:
--   resplit  equal split over one person fewer. The remainder goes to whoever
--            had the largest share of their own (the placeholder's does not
--            count); ties: who joined first, then user id.
--   added    the account takes both shares, nobody else changes.
-- The placeholder ends at 0 either way. Settlements are never in here (they
-- have one split), nor expenses the placeholder only paid for.
-- ============================================================

CREATE OR REPLACE FUNCTION merge_shares(p_trip_id uuid, p_offline_id uuid, p_user_id uuid)
RETURNS TABLE (expense_id uuid, user_id uuid, is_equal boolean, amount numeric, resplit numeric, added numeric)
LANGUAGE sql STABLE
SET search_path = public
AS $$
  WITH shared AS (
    SELECT e.id, e.amount AS total, e.currency, count(*)::int AS n, array_agg(s.amount ORDER BY s.amount) AS amounts,
           sum(s.amount) FILTER (WHERE s.user_id IN (p_offline_id, p_user_id)) AS both_amount
    FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
    WHERE e.trip_id = p_trip_id AND e.kind = 'expense'
    GROUP BY e.id
    HAVING count(*) FILTER (WHERE s.user_id IN (p_offline_id, p_user_id)) = 2
  ), ranked AS (
    SELECT x.*, s.user_id AS uid, s.amount AS own,
           (row_number() OVER (PARTITION BY x.id
              ORDER BY s.user_id = p_offline_id, s.amount DESC, tm.joined_at, s.user_id))::int AS pos
    FROM shared x
    JOIN expense_splits s ON s.expense_id = x.id
    LEFT JOIN trip_members tm ON tm.trip_id = p_trip_id AND tm.user_id = s.user_id
  )
  SELECT r.id, r.uid,
         r.amounts = (SELECT array_agg(v ORDER BY v) FROM unnest(equal_split(r.total, r.n, r.currency)) v),
         r.own,
         CASE WHEN r.uid = p_offline_id THEN 0 ELSE (equal_split(r.total, r.n - 1, r.currency))[r.pos] END,
         CASE r.uid WHEN p_offline_id THEN 0 WHEN p_user_id THEN r.both_amount ELSE r.own END
  FROM ranked r;
$$;
REVOKE EXECUTE ON FUNCTION merge_shares(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

-- Fingerprint of every expense and split in the trip, the two people and the
-- choices. Timestamps are printed in UTC, whatever the session uses.
CREATE OR REPLACE FUNCTION merge_version(p_trip_id uuid, p_offline_id uuid, p_user_id uuid, p_choices jsonb)
RETURNS text LANGUAGE sql STABLE
SET search_path = public
SET timezone = 'UTC'
AS $$
  SELECT md5(jsonb_build_array(p_trip_id, p_offline_id, p_user_id, p_choices,
    (SELECT jsonb_agg(jsonb_build_array(to_jsonb(e),
              (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.user_id) FROM expense_splits s WHERE s.expense_id = e.id)) ORDER BY e.id)
     FROM expenses e WHERE e.trip_id = p_trip_id))::text);
$$;
REVOKE EXECUTE ON FUNCTION merge_version(uuid, uuid, uuid, jsonb) FROM public, anon, authenticated, service_role;

-- Who may merge whom; the same answers for the preview and the merge.
CREATE OR REPLACE FUNCTION check_member_merge(p_trip_id uuid, p_offline_id uuid, p_user_id uuid)
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF NOT can_manage_members(p_trip_id) THEN
    RAISE EXCEPTION 'NOT_OWNER';
  END IF;
  -- One answer for merged, bound, deleted, unknown and another trip's member.
  IF NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                 WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id AND p.offline_trip_id = p_trip_id) THEN
    RAISE EXCEPTION 'MEMBER_UNAVAILABLE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                 WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id
                   AND p.offline_trip_id IS NULL AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'TARGET_UNAVAILABLE';
  END IF;
  -- one account binds at most one member per trip
  IF EXISTS (SELECT 1 FROM member_bindings b WHERE b.trip_id = p_trip_id AND b.user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_BOUND_ANOTHER';
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION check_member_merge(uuid, uuid, uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- preview_member_merge (0030) — trip creator only, changes nothing.
-- p_choices: {expense_id: 'resplit' | 'add'}, may be partial or NULL; the rest
-- gets the default (equal split → resplit, custom amounts → add). Returns
--   version      pass to merge_offline_member together with `choices`
--   choices      complete: one entry per item of `expenses`
--   expenses     both have a share: [{expense_id, title, amount, currency, paid_by, paid_at,
--                counted, is_equal, shares: [{user_id, before, resplit, add}]}]
--   settlements  with the placeholder: [{expense_id, amount, currency, from_user, to_user, status,
--                becomes_self, becomes_locked}] (locked = can't be deleted after the merge)
--   nets         [{user_id, currency, before, after}] for every member, per original
--                currency (no FX), under `choices`; same rule as countsTowardBalance
--   expense_count  how many records name the placeholder
-- ============================================================

CREATE OR REPLACE FUNCTION preview_member_merge(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  p_choices    jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_choices jsonb;
BEGIN
  PERFORM check_member_merge(p_trip_id, p_offline_id, p_user_id);

  SELECT coalesce(jsonb_object_agg(m.expense_id, CASE WHEN m.is_equal THEN 'resplit' ELSE 'add' END), '{}'::jsonb)
  INTO v_choices FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m WHERE m.user_id = p_user_id;

  -- Anything but a known choice for a listed expense is refused, never guessed.
  IF p_choices IS NOT NULL THEN
    IF jsonb_typeof(p_choices) <> 'object' THEN RAISE EXCEPTION 'INVALID_CHOICES'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_each(p_choices) c
               WHERE NOT v_choices ? c.key OR c.value NOT IN ('"resplit"'::jsonb, '"add"'::jsonb)) THEN
      RAISE EXCEPTION 'INVALID_CHOICES';
    END IF;
    v_choices := v_choices || p_choices;
  END IF;

  RETURN (
    WITH shares AS MATERIALIZED (
      SELECT m.*, CASE v_choices->>m.expense_id::text WHEN 'resplit' THEN m.resplit ELSE m.added END AS chosen
      FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m
    ), counted AS (
      SELECT e.id, e.amount, e.currency, e.paid_by FROM expenses e
      WHERE e.trip_id = p_trip_id
        AND EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id
                          AND (s.approval_status = 'rejected' OR (e.kind <> 'expense' AND s.approval_status <> 'approved')))
    ), moves (user_id, currency, before, after) AS (
      SELECT c.paid_by, c.currency, c.amount, 0 FROM counted c
      UNION ALL
      SELECT CASE c.paid_by WHEN p_offline_id THEN p_user_id ELSE c.paid_by END, c.currency, 0, c.amount FROM counted c
      UNION ALL
      SELECT s.user_id, c.currency, -s.amount, 0 FROM counted c JOIN expense_splits s ON s.expense_id = c.id
      UNION ALL
      SELECT CASE s.user_id WHEN p_offline_id THEN p_user_id ELSE s.user_id END, c.currency, 0, -coalesce(m.chosen, s.amount)
      FROM counted c JOIN expense_splits s ON s.expense_id = c.id
      LEFT JOIN shares m ON m.expense_id = s.expense_id AND m.user_id = s.user_id
      UNION ALL
      SELECT tm.user_id, c.currency, 0, 0 FROM trip_members tm CROSS JOIN (SELECT DISTINCT currency FROM counted) c
      WHERE tm.trip_id = p_trip_id
    ), nets AS (
      SELECT v.user_id, v.currency, sum(v.before) AS before, sum(v.after) AS after FROM moves v GROUP BY v.user_id, v.currency
    ), touched AS (
      SELECT e.*, s.user_id AS to_user, s.approval_status FROM expenses e
      LEFT JOIN LATERAL (SELECT * FROM expense_splits x WHERE x.expense_id = e.id AND e.kind = 'settlement' LIMIT 1) s ON true
      WHERE e.trip_id = p_trip_id
        AND (e.paid_by = p_offline_id
             OR EXISTS (SELECT 1 FROM expense_splits x WHERE x.expense_id = e.id AND x.user_id = p_offline_id))
    )
    SELECT jsonb_build_object(
      'version', merge_version(p_trip_id, p_offline_id, p_user_id, v_choices),
      'choices', v_choices,
      'expenses', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'expense_id', e.id, 'title', e.title, 'amount', e.amount, 'currency', e.currency,
                 'paid_by', e.paid_by, 'paid_at', e.paid_at, 'counted', EXISTS (SELECT 1 FROM counted c WHERE c.id = e.id),
                 'is_equal', x.is_equal, 'shares', x.list) ORDER BY e.paid_at, e.id), '[]'::jsonb)
        FROM (SELECT m.expense_id, bool_and(m.is_equal) AS is_equal,
                     jsonb_agg(jsonb_build_object('user_id', m.user_id, 'before', m.amount,
                                                  'resplit', m.resplit, 'add', m.added) ORDER BY m.user_id) AS list
              FROM shares m GROUP BY m.expense_id) x
        JOIN expenses e ON e.id = x.expense_id),
      'settlements', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'expense_id', t.id, 'amount', t.amount, 'currency', t.currency,
                 'from_user', t.paid_by, 'to_user', t.to_user, 'status', t.approval_status,
                 'becomes_self', p_user_id IN (t.paid_by, t.to_user),
                 'becomes_locked', t.approval_status = 'approved'
                   AND NOT is_offline_member(CASE t.paid_by WHEN p_offline_id THEN t.to_user ELSE t.paid_by END)
               ) ORDER BY t.paid_at, t.id), '[]'::jsonb)
        FROM touched t WHERE t.kind = 'settlement'),
      'nets', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'user_id', n.user_id, 'currency', n.currency, 'before', n.before, 'after', n.after)
                 ORDER BY tm.joined_at, n.user_id, n.currency), '[]'::jsonb)
        FROM nets n LEFT JOIN trip_members tm ON tm.trip_id = p_trip_id AND tm.user_id = n.user_id),
      'expense_count', (SELECT count(*) FROM touched)));
END;
$$;
REVOKE EXECUTE ON FUNCTION preview_member_merge(uuid, uuid, uuid, jsonb) FROM public, anon;
GRANT  EXECUTE ON FUNCTION preview_member_merge(uuid, uuid, uuid, jsonb) TO authenticated;

-- ============================================================
-- merge_offline_member (0030) — trip creator only. Does exactly what the
-- preview with this version and these choices showed, or nothing:
-- PREVIEW_OUTDATED when any expense or split changed since, or the choices are
-- not the previewed ones. Saves before / after of every row it rewrites, so
-- unbind_member can undo it. Sending the same request again returns
-- already_done = true and changes nothing.
-- Lock order: trip, expenses by id, then bind_offline_member's.
-- ============================================================

CREATE OR REPLACE FUNCTION merge_offline_member(
  p_trip_id    uuid,
  p_offline_id uuid,
  p_user_id    uuid,
  p_version    text,
  p_choices    jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id   bigint;
  v_name text;
BEGIN
  PERFORM 1 FROM trips t WHERE t.id = p_trip_id FOR UPDATE;

  -- Double click / retry after a lost response.
  SELECT b.offline_name INTO v_name
  FROM member_merges m
  JOIN member_bindings b ON b.trip_id = m.trip_id AND b.user_id = m.user_id AND b.offline_id = m.offline_id
  WHERE m.trip_id = p_trip_id AND m.offline_id = p_offline_id AND m.user_id = p_user_id
    AND m.undone_at IS NULL AND m.version = p_version AND can_manage_members(m.trip_id);
  IF v_name IS NOT NULL THEN
    RETURN jsonb_build_object('offline_name', v_name, 'already_done', true);
  END IF;

  PERFORM check_member_merge(p_trip_id, p_offline_id, p_user_id);
  PERFORM lock_trip_expenses(p_trip_id);

  IF p_version IS DISTINCT FROM merge_version(p_trip_id, p_offline_id, p_user_id, p_choices) THEN
    RAISE EXCEPTION 'PREVIEW_OUTDATED';
  END IF;
  -- The version is no secret, so a caller could make one up for bad choices.
  IF p_choices IS DISTINCT FROM preview_member_merge(p_trip_id, p_offline_id, p_user_id, p_choices)->'choices' THEN
    RAISE EXCEPTION 'INVALID_CHOICES';
  END IF;

  INSERT INTO member_merges (trip_id, offline_id, user_id, version, offline_joined_at)
  SELECT p_trip_id, p_offline_id, p_user_id, p_version, tm.joined_at
  FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = p_offline_id
  RETURNING id INTO v_id;
  INSERT INTO member_merge_rows (merge_id, kind, row_id, before)
  SELECT v_id, 'expense', e.id, merge_expense_state(e.id) FROM expenses e
  WHERE e.trip_id = p_trip_id
    AND (e.paid_by = p_offline_id
         OR EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = e.id AND s.user_id = p_offline_id))
  UNION ALL
  -- the same logs bind_offline_member rewrites
  SELECT v_id, 'log', a.id, a.details FROM activity_logs a
  WHERE a.trip_id = p_trip_id AND a.details::text LIKE '%' || p_offline_id || '%'
    AND a.action NOT IN ('member.bound', 'member.unbound');

  -- Re-split first, leaving the placeholder 0; bind_offline_member then adds
  -- the placeholder's share to the account's, which is the 'add' choice.
  UPDATE expense_splits s SET amount = m.resplit
  FROM merge_shares(p_trip_id, p_offline_id, p_user_id) m
  WHERE s.expense_id = m.expense_id AND s.user_id = m.user_id
    AND p_choices->>m.expense_id::text = 'resplit';
  -- bind keeps the account's state; a refusal of either share must survive,
  -- or an old rejected expense would start to count.
  UPDATE expense_splits u SET approval_status = 'rejected'
  FROM expense_splits o JOIN expenses e ON e.id = o.expense_id
  WHERE e.trip_id = p_trip_id AND o.user_id = p_offline_id AND o.approval_status = 'rejected'
    AND u.expense_id = o.expense_id AND u.user_id = p_user_id;

  SELECT b.o_name INTO v_name FROM bind_offline_member(p_trip_id, p_offline_id, p_user_id) b;

  UPDATE member_merge_rows r
  SET after = CASE r.kind WHEN 'expense' THEN merge_expense_state(r.row_id)
                          ELSE (SELECT a.details FROM activity_logs a WHERE a.id = r.row_id) END
  WHERE r.merge_id = v_id;

  RETURN jsonb_build_object('offline_name', v_name, 'already_done', false);
END;
$$;
REVOKE EXECUTE ON FUNCTION merge_offline_member(uuid, uuid, uuid, text, jsonb) FROM public, anon;
GRANT  EXECUTE ON FUNCTION merge_offline_member(uuid, uuid, uuid, text, jsonb) TO authenticated;

-- The one answer to "may the caller manage 臨時成員 here": a member whose
-- account is not deleted, and the trip's creator or a manager. Never NULL.
CREATE OR REPLACE FUNCTION can_manage_members(p_trip_id uuid)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM trip_members me
    JOIN trips t ON t.id = me.trip_id
    JOIN profiles p ON p.id = me.user_id AND p.deleted_at IS NULL
    WHERE me.trip_id = p_trip_id AND me.user_id = auth.uid()
      AND (me.is_manager OR t.created_by = me.user_id));
$$;
REVOKE EXECUTE ON FUNCTION can_manage_members(uuid) FROM public, anon, authenticated, service_role;

-- ============================================================
-- set_trip_manager (0032) — trip creator only: makes a member with an account a
-- manager, or no longer one. Asking for what already is changes and logs nothing.
-- Locks the trip like merge and unbind, so either they finish first or they
-- see the change; then the profile, so an account being deleted is not missed.
-- ============================================================

CREATE OR REPLACE FUNCTION set_trip_manager(p_trip_id uuid, p_user_id uuid, p_manager boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
BEGIN
  SELECT t.created_by INTO v_owner FROM trips t WHERE t.id = p_trip_id FOR UPDATE;
  PERFORM 1 FROM profiles p WHERE p.id = p_user_id FOR SHARE;

  IF v_owner IS NULL
     OR NOT EXISTS (SELECT 1 FROM trip_members tm WHERE tm.trip_id = p_trip_id AND tm.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'NOT_MEMBER';
  END IF;
  IF v_owner <> auth.uid() OR NOT can_manage_members(p_trip_id) THEN RAISE EXCEPTION 'NOT_OWNER'; END IF;
  IF p_manager IS NULL THEN RAISE EXCEPTION 'INVALID_VALUE'; END IF;
  -- One answer for the creator, 臨時成員, deleted accounts and non-members.
  IF p_user_id = v_owner
     OR NOT EXISTS (SELECT 1 FROM trip_members tm JOIN profiles p ON p.id = tm.user_id
                    WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id
                      AND p.offline_trip_id IS NULL AND p.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'TARGET_UNAVAILABLE';
  END IF;

  UPDATE trip_members tm SET is_manager = p_manager
  WHERE tm.trip_id = p_trip_id AND tm.user_id = p_user_id AND tm.is_manager <> p_manager;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO activity_logs (trip_id, actor_id, action, details)
  VALUES (p_trip_id, auth.uid(), CASE WHEN p_manager THEN 'member.manager_added' ELSE 'member.manager_removed' END,
          jsonb_build_object('user_id', p_user_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION set_trip_manager(uuid, uuid, boolean) FROM public, anon;
GRANT  EXECUTE ON FUNCTION set_trip_manager(uuid, uuid, boolean) TO authenticated;

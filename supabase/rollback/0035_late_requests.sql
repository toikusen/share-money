-- Undoes 0035. Put the previous website back first; 0034 and 0033 only after this.
-- Kept, because the previous website works with them and they must not start over
-- once 0035 is back: expenses.version with its triggers, write_requests.expense_version
-- and trip_requests. No row is touched.
-- With this, a late rejection can turn a confirmed settlement around again (0029).
DROP FUNCTION IF EXISTS save_expense(uuid, integer, uuid[], uuid, text, numeric, text, uuid, timestamptz, jsonb, text);
DROP FUNCTION IF EXISTS drop_expense(uuid, integer);
DROP FUNCTION IF EXISTS answer_settlement(uuid, boolean);
DROP FUNCTION IF EXISTS create_trip_once(uuid, text, numeric, date, date, text, text);
DROP FUNCTION IF EXISTS expense_now(uuid);

-- 0029's bodies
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

NOTIFY pgrst, 'reload schema';

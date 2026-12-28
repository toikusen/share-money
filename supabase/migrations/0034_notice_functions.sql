-- 0034: the four writes that tell people something also answer what they changed.
--
-- Only adds functions; each calls the one the website used until now, so who may
-- do what, the activity log and the error codes stay as they are, and this goes
-- live before the website does. Needs 0033.
-- Design: docs/design/SHARE-NOTIFY-1-notifications.md
--   psql -v ON_ERROR_STOP=1 -1 -f supabase/migrations/0034_notice_functions.sql
-- Rollback: supabase/rollback/0034_notice_functions.sql, in this order: website, 0034,
-- 0033. record_settlement calls a function of 0033.
--
-- Every write takes the trip row FOR SHARE first (0029). These take it FOR
-- UPDATE, so nothing else changes the ledger between the answer and the write.
-- They must stay plpgsql and VOLATILE with one statement per step: each
-- statement then sees what was committed while the lock was awaited.

-- One record the way the settlement page loads it. No permission check: internal.
CREATE OR REPLACE FUNCTION notice_record(p_expense_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'id', e.id, 'trip_id', e.trip_id, 'created_by', e.created_by, 'kind', e.kind, 'title', e.title,
    'amount', e.amount, 'currency', e.currency, 'paid_by', e.paid_by, 'paid_at', e.paid_at, 'created_at', e.created_at,
    'expense_splits', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'expense_id', s.expense_id, 'user_id', s.user_id, 'amount', s.amount, 'approval_status', s.approval_status)), '[]'::jsonb)
      FROM expense_splits s WHERE s.expense_id = e.id))
  FROM expenses e WHERE e.id = p_expense_id;
$$;
REVOKE EXECUTE ON FUNCTION notice_record(uuid) FROM public, anon, authenticated, service_role;

-- Everything needed to tell whether a trip is settled. Internal as well.
CREATE OR REPLACE FUNCTION notice_ledger(p_trip_id uuid)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'name', t.name, 'foreign_currency', t.foreign_currency, 'exchange_rate', t.exchange_rate,
    'records', (SELECT coalesce(jsonb_agg(notice_record(e.id)), '[]'::jsonb) FROM expenses e WHERE e.trip_id = t.id))
  FROM trips t WHERE t.id = p_trip_id;
$$;
REVOKE EXECUTE ON FUNCTION notice_ledger(uuid) FROM public, anon, authenticated, service_role;

-- update_expense_with_splits; returns {actor, before, after}.
CREATE OR REPLACE FUNCTION change_expense(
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
DECLARE v_before jsonb;
BEGIN
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  v_before := notice_record(p_expense_id);
  PERFORM update_expense_with_splits(p_expense_id, p_title, p_amount, p_currency, p_paid_by, p_paid_at, p_splits, p_note);
  RETURN jsonb_build_object('actor', auth.uid(), 'before', v_before, 'after', notice_record(p_expense_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION change_expense(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION change_expense(uuid, text, numeric, text, uuid, timestamptz, jsonb, text) TO authenticated;

-- delete_expense; returns {actor, before}, or NULL when it was already gone.
CREATE OR REPLACE FUNCTION remove_expense(p_expense_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_before jsonb;
BEGIN
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  -- A direct DELETE (expenses_delete policy) does not lock the trip.
  PERFORM 1 FROM expenses WHERE id = p_expense_id FOR UPDATE;
  v_before := notice_record(p_expense_id);
  PERFORM delete_expense(p_expense_id);
  IF v_before IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('actor', auth.uid(), 'before', v_before);
END;
$$;
REVOKE EXECUTE ON FUNCTION remove_expense(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION remove_expense(uuid) TO authenticated;

-- approve_expense; returns {actor, record, ledger}, or NULL when nothing changed.
-- The ledger is read before the lock is given back, so of two last repayments
-- confirmed at once only the second one finds everything settled.
CREATE OR REPLACE FUNCTION confirm_settlement(p_expense_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_record jsonb;
BEGIN
  PERFORM 1 FROM trips WHERE id = (SELECT trip_id FROM expenses WHERE id = p_expense_id) FOR UPDATE;
  IF approve_expense(p_expense_id) IS NULL THEN RETURN NULL; END IF;
  v_record := notice_record(p_expense_id);
  RETURN jsonb_build_object('actor', auth.uid(), 'record', v_record, 'ledger', notice_ledger((v_record->>'trip_id')::uuid));
END;
$$;
REVOKE EXECUTE ON FUNCTION confirm_settlement(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION confirm_settlement(uuid) TO authenticated;

-- create_settlement_once; returns {status, actor}, and {record, ledger} as well
-- when it was recorded just now and counts at once (with a 臨時成員).
CREATE OR REPLACE FUNCTION record_settlement(
  p_request_id uuid,
  p_trip_id    uuid,
  p_to_user    uuid,
  p_amount     numeric,
  p_currency   text,
  p_paid_at    timestamptz,
  p_from_user  uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_record jsonb;
  v_answer jsonb;
BEGIN
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR UPDATE;
  -- Passed on untouched: 0033 compares them with the first time they were sent.
  v_status := create_settlement_once(p_request_id, p_trip_id, p_to_user, p_amount, p_currency, p_paid_at, p_from_user);
  v_answer := jsonb_build_object('status', v_status, 'actor', auth.uid());
  IF v_status IS DISTINCT FROM 'created' THEN RETURN v_answer; END IF;

  SELECT notice_record(w.expense_id) INTO v_record FROM write_requests w
  WHERE w.user_id = auth.uid() AND w.request_id = p_request_id;
  IF v_record #>> '{expense_splits,0,approval_status}' IS DISTINCT FROM 'approved' THEN RETURN v_answer; END IF;
  RETURN v_answer || jsonb_build_object('record', v_record, 'ledger', notice_ledger(p_trip_id));
END;
$$;
REVOKE EXECUTE ON FUNCTION record_settlement(uuid, uuid, uuid, numeric, text, timestamptz, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION record_settlement(uuid, uuid, uuid, numeric, text, timestamptz, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

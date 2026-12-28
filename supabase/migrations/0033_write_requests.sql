-- 0033: recording an expense or a settlement at most once per filled-in form.
--
-- The page sends the same request id however often it is pressed. Only adds: the
-- functions in use are unchanged, so this goes live before the website does.
-- Design: docs/design/SHARE-OFFLINE-1-no-double-entry.md

CREATE TABLE IF NOT EXISTS write_requests (
  user_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  trip_id    uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  digest     text NOT NULL,
  -- No foreign key: the row outlives a deleted expense, so that a request
  -- arriving late does not bring it back.
  expense_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
CREATE INDEX IF NOT EXISTS write_requests_trip_idx ON write_requests (trip_id);
ALTER TABLE write_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON write_requests FROM public, anon, authenticated, service_role;

-- NULL = the id is claimed and the caller has to write; otherwise the answer.
-- A second request with the same id waits here until the first one ends.
CREATE OR REPLACE FUNCTION claim_write_request(p_request_id uuid, p_trip_id uuid, p_digest text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_digest text;
BEGIN
  IF p_request_id IS NULL THEN RAISE EXCEPTION 'REQUEST_ID_REQUIRED'; END IF;
  -- Trip row first, like every write since 0029.
  PERFORM 1 FROM trips WHERE id = p_trip_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_MEMBER'; END IF;

  INSERT INTO write_requests (user_id, request_id, trip_id, digest)
  VALUES (auth.uid(), p_request_id, p_trip_id, p_digest)
  ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN NULL; END IF;

  SELECT digest INTO v_digest FROM write_requests
  WHERE user_id = auth.uid() AND request_id = p_request_id;
  RETURN CASE WHEN v_digest = p_digest THEN 'already_done' ELSE 'changed' END;
END;
$$;
REVOKE EXECUTE ON FUNCTION claim_write_request(uuid, uuid, text) FROM public, anon, authenticated, service_role;

-- Returns created | already_done | changed (recorded before with other content;
-- nothing is written).
CREATE OR REPLACE FUNCTION create_expense_once(
  p_request_id uuid,
  p_trip_id    uuid,
  p_title      text,
  p_amount     numeric,
  p_currency   text,
  p_paid_by    uuid,
  p_paid_at    timestamptz,
  p_splits     jsonb,
  p_note       text DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_done text;
BEGIN
  v_done := claim_write_request(p_request_id, p_trip_id, md5(jsonb_build_array(
    'expense', p_trip_id, p_title, p_amount, p_currency, p_paid_by, p_paid_at AT TIME ZONE 'UTC', p_splits, p_note)::text));
  IF v_done IS NOT NULL THEN RETURN v_done; END IF;

  UPDATE write_requests
  SET expense_id = create_expense_with_splits(p_trip_id, p_title, p_amount, p_currency, p_paid_by, p_paid_at, p_splits, p_note)
  WHERE user_id = auth.uid() AND request_id = p_request_id;
  RETURN 'created';
END;
$$;
REVOKE EXECUTE ON FUNCTION create_expense_once(uuid, uuid, text, numeric, text, uuid, timestamptz, jsonb, text) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_expense_once(uuid, uuid, text, numeric, text, uuid, timestamptz, jsonb, text) TO authenticated;

CREATE OR REPLACE FUNCTION create_settlement_once(
  p_request_id uuid,
  p_trip_id    uuid,
  p_to_user    uuid,
  p_amount     numeric,
  p_currency   text,
  p_paid_at    timestamptz,
  p_from_user  uuid DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_done text;
BEGIN
  v_done := claim_write_request(p_request_id, p_trip_id, md5(jsonb_build_array(
    'settlement', p_trip_id, p_to_user, p_amount, p_currency, p_paid_at AT TIME ZONE 'UTC', p_from_user)::text));
  IF v_done IS NOT NULL THEN RETURN v_done; END IF;

  UPDATE write_requests
  SET expense_id = create_settlement(p_trip_id, p_to_user, p_amount, p_currency, p_paid_at, p_from_user)
  WHERE user_id = auth.uid() AND request_id = p_request_id;
  RETURN 'created';
END;
$$;
REVOKE EXECUTE ON FUNCTION create_settlement_once(uuid, uuid, uuid, numeric, text, timestamptz, uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION create_settlement_once(uuid, uuid, uuid, numeric, text, timestamptz, uuid) TO authenticated;

-- Whether one of my own requests was recorded.
CREATE OR REPLACE FUNCTION write_request_recorded(p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM write_requests WHERE user_id = auth.uid() AND request_id = p_request_id)
$$;
REVOKE EXECUTE ON FUNCTION write_request_recorded(uuid) FROM public, anon;
GRANT  EXECUTE ON FUNCTION write_request_recorded(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- Old revisions still depend on the 0285 mirror. A missing or disabled
-- trigger would break writes during the rollout or after a rollback.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr)
    WHERE t.tgrelid = 'payment_requests'::regclass
      AND t.tgname = 'payment_request_expiry_instant'
      AND t.tgfoid = 'sdp_mirror_payment_request_expiry()'::regprocedure
      AND t.tgenabled IN ('O', 'A')
      AND t.tgtype = 23 -- ROW | BEFORE | INSERT | UPDATE
      AND a.attname = 'expires_at'
      AND t.tgqual IS NULL
  ) THEN
    RAISE EXCEPTION 'Payment Request expiry requires the 0285 mirror';
  END IF;
END;
$$;

-- Probe the installed function in isolation. The old 0268 trigger had the
-- same name and signature but silently erased an expiry on native inserts.
CREATE TEMP TABLE payment_request_expiry_probe (
  expires_at TEXT, expires_at_ts TIMESTAMPTZ
) ON COMMIT DROP;
CREATE TRIGGER payment_request_expiry_instant
BEFORE INSERT OR UPDATE OF expires_at ON payment_request_expiry_probe
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_request_expiry();

DO $$
DECLARE
  sample TEXT := '2026-03-08T10:30:00.001Z';
BEGIN
  INSERT INTO payment_request_expiry_probe
  VALUES (sample, NULL), (NULL, sdp_parse_timestamp(sample));

  IF (SELECT count(*) FROM payment_request_expiry_probe
      WHERE expires_at = sample AND expires_at_ts = sdp_parse_timestamp(sample)) <> 2 THEN
    RAISE EXCEPTION 'Payment Request expiry requires the 0285 mirror';
  END IF;
END;
$$;

ALTER TABLE payment_requests VALIDATE CONSTRAINT payment_request_expiry_matches;

-- Install both entry points only after validation. If a binary reaches an
-- older database, public reads and sponsorship claims must fail before they
-- can interpret an unbackfilled NULL as a request that never expires.
CREATE FUNCTION sdp_payment_request_expiry_text(value TIMESTAMPTZ)
RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT sdp_format_timestamp(value);
$$;

CREATE FUNCTION sdp_payment_request_is_live(value TIMESTAMPTZ)
RETURNS BOOLEAN
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT value IS NULL OR value > now();
$$;

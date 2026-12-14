-- sdp:migration-compat: breaking
-- Stabilize the schema during the catalog checks. The stronger lock at the
-- drop is only for metadata changes. No row scan or data rewrite runs here.
LOCK TABLE payment_requests IN SHARE UPDATE EXCLUSIVE MODE;

DO $$
DECLARE
  requests REGCLASS := 'payment_requests'::regclass;
  legacy SMALLINT;
  native SMALLINT;
  legacy_indexes TEXT[];
BEGIN
  SELECT attnum INTO STRICT legacy FROM pg_attribute
    WHERE attrelid = requests AND attname = 'expires_at' AND NOT attisdropped;

  SELECT attnum INTO STRICT native FROM pg_attribute
    WHERE attrelid = requests AND attname = 'expires_at_ts' AND NOT attisdropped
      AND atttypid = 'timestamptz'::regtype;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = requests AND contype = 'c' AND convalidated
      AND native = ANY(conkey)
      AND ((conname = 'payment_request_expiry_wire' AND NOT legacy = ANY(conkey))
        OR (conname IN ('payment_request_expiry_matches', 'payment_request_expiry_exact')
            AND legacy = ANY(conkey)))
  ) <> 3 OR to_regprocedure('sdp_payment_request_expiry_text(timestamptz)') IS NULL
    OR to_regprocedure('sdp_payment_request_is_live(timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'Payment Request expiry cutover is incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = requests AND tgname = 'payment_request_expiry_instant'
      AND tgfoid = 'sdp_mirror_payment_request_expiry()'::regprocedure
      AND tgenabled IN ('O', 'A') AND legacy = ANY(tgattr)
      AND tgtype = 23 AND tgqual IS NULL
  ) THEN
    RAISE EXCEPTION 'Payment Request expiry mirror is missing or disabled';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_attribute s ON s.attrelid = i.indrelid AND s.attnum = i.indkey[0]
    WHERE i.indrelid = requests
      AND i.indexrelid = to_regclass('idx_payment_requests_status_expiry_instant')
      AND i.indisvalid AND i.indisready AND i.indkey[1] = native
      AND s.attname = 'status'
  ) THEN
    RAISE EXCEPTION 'Payment Request native expiry index is unavailable';
  END IF;

  -- RESTRICT still removes local constraints and indexes automatically,
  -- including an index that only references the column in its predicate.
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = requests AND legacy = ANY(conkey)
      AND conname NOT IN ('payment_request_expiry_matches', 'payment_request_expiry_exact')
  ) THEN
    RAISE EXCEPTION 'Unexpected Payment Request legacy expiry constraint';
  END IF;

  SELECT array_agg(c.relname::text ORDER BY c.relname) INTO legacy_indexes
  FROM pg_depend d
  JOIN pg_class c ON c.oid = d.objid AND d.classid = 'pg_class'::regclass
  WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = requests
    AND d.refobjsubid = legacy AND c.relkind = 'i';

  IF legacy_indexes IS DISTINCT FROM ARRAY[
    'idx_payment_requests_awaiting',
    'idx_payment_requests_expired_expires_at',
    'idx_payment_requests_expiry_backfill_pending'
  ] THEN
    RAISE EXCEPTION 'Unexpected Payment Request legacy expiry indexes';
  END IF;
END;
$$;

DROP TRIGGER payment_request_expiry_instant ON payment_requests;
DROP FUNCTION sdp_mirror_payment_request_expiry();
ALTER TABLE payment_requests
  DROP CONSTRAINT payment_request_expiry_matches,
  DROP CONSTRAINT payment_request_expiry_exact,
  DROP COLUMN expires_at RESTRICT;

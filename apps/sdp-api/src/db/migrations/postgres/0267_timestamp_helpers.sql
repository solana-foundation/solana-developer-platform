-- Parse persisted application timestamps independently of the session timezone.
-- The space-separated, offset-free form came from sdp_datetime_now() and
-- represents UTC. Preserve JavaScript's millisecond precision for comparisons
-- by truncating the fraction before casting, since PostgreSQL otherwise rounds
-- fractions longer than six digits.
CREATE FUNCTION sdp_parse_timestamp(value TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE
  wall_time TEXT;
  utc_offset INTERVAL := interval '0 seconds';
BEGIN
  IF value COLLATE "C" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])?$' THEN
    RAISE EXCEPTION 'Invalid SDP timestamp' USING ERRCODE = '22007';
  END IF;

  wall_time := regexp_replace(value COLLATE "C", '([.][0-9]{3})[0-9]+', E'\\1');
  IF right(wall_time, 6) COLLATE "C" ~ '^[+-][0-9]{2}:[0-9]{2}$' THEN
    utc_offset := right(wall_time, 6)::INTERVAL;
    wall_time := left(wall_time, -6);
  ELSE
    wall_time := rtrim(wall_time, 'Z');
  END IF;

  -- The old API accepted ISO year 0000. PostgreSQL spells it 0001 BC.
  IF left(wall_time, 4) = '0000' THEN
    wall_time := '0001' || substring(wall_time FROM 5) || ' BC';
  END IF;
  RETURN (wall_time::TIMESTAMP - utc_offset) AT TIME ZONE 'UTC';
END;
$$;

-- Report and sweep past unreadable legacy values without accepting them as
-- valid instants. Keep the strict parser for data repair and write validation.
-- PostgreSQL 16 cannot open the exception handler's subtransaction in parallel.
CREATE FUNCTION sdp_try_parse_timestamp(value TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql IMMUTABLE STRICT
AS $$
BEGIN
  RETURN sdp_parse_timestamp(value);
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow
               OR invalid_time_zone_displacement_value THEN
  RETURN NULL;
END;
$$;

-- Serialize a typed instant with the same precision and zone as Date.toISOString.
CREATE FUNCTION sdp_format_timestamp(value TIMESTAMPTZ)
RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT to_char(instant, (
    CASE WHEN extract(year FROM instant) = -1 THEN '"0000"' ELSE 'YYYY' END
  ) || '-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM (SELECT value AT TIME ZONE 'UTC' AS instant) utc;
$$;

CREATE OR REPLACE FUNCTION sdp_iso_now()
RETURNS TEXT
LANGUAGE sql STABLE
AS $$
  SELECT sdp_format_timestamp(now());
$$;

-- Old revisions and defaults still call this helper. Keep its result type so
-- prepared queries survive the rollout. Existing values, including audit hash
-- inputs, remain byte-for-byte unchanged.
CREATE OR REPLACE FUNCTION sdp_datetime_now()
RETURNS TEXT
LANGUAGE sql
AS $$
  SELECT sdp_iso_now();
$$;

-- Ledger verification parses legacy intent timestamps to measure their age.
-- Its hashes continue to use the original stored strings.
ALTER FUNCTION sdp_verify_audit_ledger(BIGINT, TEXT) SET TimeZone TO 'UTC';

ALTER TABLE schema_migrations ALTER COLUMN applied_at SET DEFAULT sdp_iso_now();

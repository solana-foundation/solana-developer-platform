-- Native inserts keep the text expiry available to rollback revisions without
-- changing the trigger events or rewriting historical requests. Typed-only
-- updates from the backfill still leave the original text untouched.
CREATE OR REPLACE FUNCTION sdp_mirror_payment_request_expiry()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  canonical_expiry TEXT;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.expires_at_ts IS NOT NULL THEN
    canonical_expiry := sdp_format_timestamp(NEW.expires_at_ts);
    IF sdp_parse_timestamp(canonical_expiry) IS DISTINCT FROM NEW.expires_at_ts
       OR (NEW.expires_at IS NOT NULL
           AND sdp_parse_timestamp(NEW.expires_at) IS DISTINCT FROM NEW.expires_at_ts) THEN
      RAISE EXCEPTION 'Payment Request expiry columns must encode the same UTC millisecond'
        USING ERRCODE = '22007';
    END IF;
    NEW.expires_at := COALESCE(NEW.expires_at, canonical_expiry);
  ELSE
    NEW.expires_at_ts := sdp_parse_timestamp(NEW.expires_at);
  END IF;
  RETURN NEW;
END;
$$;

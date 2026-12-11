-- Deploy the explicit Payment Request projections from 0267's release first.
-- Keeping the text column as the write source lets both revisions mirror expiry
-- and lets the backfill fill only historical rows without holding a DDL lock.
ALTER TABLE payment_requests ADD COLUMN expires_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_request_expiry()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.expires_at_ts := sdp_parse_timestamp(NEW.expires_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_request_expiry_instant
BEFORE INSERT OR UPDATE OF expires_at ON payment_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_request_expiry();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE frozen_accounts
  ADD COLUMN frozen_at_ts TIMESTAMPTZ,
  ADD COLUMN unfrozen_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_frozen_accounts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.frozen_at_ts := sdp_mirror_timestamp(
    NEW.frozen_at, OLD.frozen_at, OLD.frozen_at_ts);
  NEW.unfrozen_at_ts := sdp_mirror_timestamp(
    NEW.unfrozen_at, OLD.unfrozen_at, OLD.unfrozen_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  frozen_at, frozen_at_ts,
  unfrozen_at, unfrozen_at_ts
ON frozen_accounts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_frozen_accounts();

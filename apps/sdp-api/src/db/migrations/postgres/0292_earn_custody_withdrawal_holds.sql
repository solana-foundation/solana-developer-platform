-- Older sweepers use the build's original block height even after custody
-- takes ownership. Mark both rows under lock. A writer has to explicitly
-- clear the hold on promotion or definitive nonexecution before deleting.
ALTER TABLE earn_vault_withdrawal_request_reservations
    ADD COLUMN custody_held BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE earn_vault_withdrawal_request_pda_leases
    ADD COLUMN custody_held BOOLEAN NOT NULL DEFAULT FALSE;

CREATE FUNCTION sdp_keep_custody_withdrawal_hold() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN NULL;
  END IF;
  IF NEW.custody_held THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER keep_custody_withdrawal_reservation
  BEFORE DELETE OR UPDATE ON earn_vault_withdrawal_request_reservations
  FOR EACH ROW WHEN (OLD.custody_held) EXECUTE FUNCTION sdp_keep_custody_withdrawal_hold();

CREATE TRIGGER keep_custody_withdrawal_lease
  BEFORE DELETE OR UPDATE ON earn_vault_withdrawal_request_pda_leases
  FOR EACH ROW WHEN (OLD.custody_held) EXECUTE FUNCTION sdp_keep_custody_withdrawal_hold();

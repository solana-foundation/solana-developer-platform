-- Check both constraints under SHARE UPDATE EXCLUSIVE while normal writes
-- continue. Both stay enforced through the subsequent column drop.
ALTER TABLE payment_requests
  VALIDATE CONSTRAINT payment_request_expiry_exact,
  VALIDATE CONSTRAINT payment_request_expiry_wire;

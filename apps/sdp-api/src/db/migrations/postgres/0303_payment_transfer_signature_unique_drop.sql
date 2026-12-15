-- sdp:migration-compat: breaking
-- The global signature constraint gives way to 0302, unique among SDP
-- operations, and 0300, unique by movement among recorded deposits (ADR 0015).
-- No code names the constraint or relies on its conflict, so the previous
-- image keeps working: it only stops refusing a second row per signature,
-- which it never writes.
ALTER TABLE payment_transfers DROP CONSTRAINT IF EXISTS payment_transfers_signature_key;

-- Older revisions read operations.intent through a strict schema.
ALTER TABLE operations ADD COLUMN sponsor_fees boolean;

-- Only the owner-signed stage can request a sponsor signature. Completed
-- signatures live in the existing outbox, with the fee payer's transaction id.
ALTER TABLE operation_attempts ADD COLUMN embedded_signing jsonb;

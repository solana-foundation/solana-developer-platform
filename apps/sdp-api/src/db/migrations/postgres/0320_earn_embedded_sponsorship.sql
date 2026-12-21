-- An owner authorization cannot be broadcast until the worker obtains the sponsor signature.
-- Keep it separate from the fully signed outbox and its on-chain transaction id.
ALTER TABLE operation_attempts ADD COLUMN owner_signed_transaction TEXT;

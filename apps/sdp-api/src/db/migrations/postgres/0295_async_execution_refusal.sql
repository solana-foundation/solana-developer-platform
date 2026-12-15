-- A transient provider read can replace operations.error. Keep the original
-- admission decision with the attempt, separate from owner cancellation.
ALTER TABLE operation_attempts ADD COLUMN execution_refusal JSONB;

-- An outcome and its marker commit together under the audit writer lock.
ALTER TABLE operation_attempts ADD COLUMN acceptance_audited_at timestamptz,
    ADD COLUMN acceptance_audit_retry_at timestamptz;

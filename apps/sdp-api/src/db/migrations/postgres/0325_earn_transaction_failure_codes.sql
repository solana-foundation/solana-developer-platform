-- Older writers only recorded prose. Leave those rows unclassified because
-- their messages cannot establish which chain evidence the writer checked.
ALTER TABLE earn_movements
  ADD COLUMN failure_code TEXT,
  ADD CONSTRAINT earn_movements_failure_code_check
    CHECK (failure_code IS NULL OR
      (status = 'failed' AND failure_code IN ('TRANSACTION_EXPIRED', 'TRANSACTION_FAILED'))
    ) NOT VALID;

ALTER TABLE earn_vault_withdrawal_requests
  ADD COLUMN failure_code TEXT,
  ADD CONSTRAINT earn_vault_withdrawal_requests_failure_code_check
    CHECK (failure_code IS NULL OR
      (status = 'failed' AND failure_code IN ('TRANSACTION_EXPIRED', 'TRANSACTION_FAILED'))
    ) NOT VALID;

ALTER TABLE earn_vault_withdrawal_request_actions
  ADD COLUMN failure_code TEXT,
  ADD CONSTRAINT earn_vault_withdrawal_request_actions_failure_code_check
    CHECK (failure_code IS NULL OR
      (status = 'failed' AND failure_code IN ('TRANSACTION_EXPIRED', 'TRANSACTION_FAILED'))
    ) NOT VALID;

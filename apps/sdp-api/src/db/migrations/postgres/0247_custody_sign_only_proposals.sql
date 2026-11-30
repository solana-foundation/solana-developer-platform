-- Expand only. Old revisions keep their signing table until the contract release.
ALTER TABLE custody_proposals
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'transfer',
  ADD COLUMN signing_deadline TEXT,
  ADD COLUMN movement TEXT,
  ADD COLUMN request_id TEXT,
  ADD COLUMN signing_origin TEXT,
  ALTER COLUMN payment_transfer_id DROP NOT NULL;
ALTER TABLE custody_proposals ADD CONSTRAINT custody_proposals_kind_check CHECK (
  (kind = 'transfer' AND payment_transfer_id IS NOT NULL AND signing_deadline IS NULL
    AND movement IS NULL AND request_id IS NULL AND signing_origin IS NULL)
  OR (kind = 'sign_only' AND payment_transfer_id IS NULL AND custody_wallet_id IS NOT NULL
    AND provider = 'fireblocks' AND signing_deadline IS NOT NULL AND signing_origin IS NOT NULL
    AND ((signing_origin = 'request' AND movement IS NOT NULL)
      OR (signing_origin = 'legacy' AND movement IS NULL)))
) NOT VALID;

-- Expand 0231's phase/product checks in place; existing transfer states remain legal.
ALTER TABLE custody_proposals DROP CONSTRAINT custody_proposals_provider_phase_check,
  ADD CONSTRAINT custody_proposals_provider_phase_check CHECK (
  provider_phase IN ('unsent','submitting','absent','pending','executing','completed','signed',
    'failed','cancelled','not_sent','never_accepted')
) NOT VALID;
ALTER TABLE custody_proposals ADD CONSTRAINT custody_proposals_phase_kind_check CHECK (
  (kind = 'transfer' AND provider_phase <> 'signed') OR
  (kind = 'sign_only' AND provider_phase <> 'completed')
) NOT VALID;
ALTER TABLE custody_proposals DROP CONSTRAINT custody_proposals_check2,
  ADD CONSTRAINT custody_proposals_check2 CHECK (
  (provider_phase IN ('unsent','submitting','absent','not_sent','never_accepted')
    AND authorization_state IN ('authorized','refused'))
  OR (provider_phase IN ('pending','executing','signed','failed','cancelled')
    AND authorization_state IN ('authorized','refused','cancel_requested','cancel_ambiguous',
      'cancel_declined','cancel_retry_requested','cancel_retry_ambiguous','cancel_acknowledged'))
  OR (provider_phase = 'completed'
    AND authorization_state IN ('authorized','committed_after_refusal','refusal_alerted'))
) NOT VALID;
ALTER TABLE custody_proposals DROP CONSTRAINT custody_proposals_check12,
  ADD CONSTRAINT custody_proposals_check12 CHECK (
    provider_phase NOT IN ('pending','executing','completed','signed') OR provider_transaction_id IS NOT NULL
  ) NOT VALID;
-- The compatibility projection must accept new provider status text too.
ALTER TABLE fireblocks_signing_proposals DROP CONSTRAINT fireblocks_signing_proposals_status_check,
  ADD CONSTRAINT fireblocks_signing_proposals_status_check CHECK (length(status) > 0) NOT VALID;

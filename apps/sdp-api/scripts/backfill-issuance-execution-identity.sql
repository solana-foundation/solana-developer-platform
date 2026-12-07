\set ON_ERROR_STOP on

-- Idempotent catch-up for drafts created by old instances during deployment.
-- Run after old Issuance writers drain, then run the audit. Never infer a
-- deployed token's signer or any historical transaction signer.

\echo '=== Issuance exact identity before catch-up ==='
SELECT COUNT(*) AS pending_drafts_without_exact_wallet
FROM issued_tokens
WHERE status = 'pending'
  AND mint_address IS NULL
  AND signing_wallet_id IS NOT NULL
  AND signing_custody_wallet_id IS NULL;

BEGIN;

WITH unique_matches AS (
    SELECT token.id AS token_id, MIN(wallet.id) AS custody_wallet_id
    FROM issued_tokens token
    JOIN custody_wallets wallet
      ON wallet.organization_id = token.organization_id
     AND wallet.project_id = token.project_id
     AND wallet.wallet_id = token.signing_wallet_id
    WHERE token.status = 'pending'
      AND token.mint_address IS NULL
      AND token.signing_wallet_id IS NOT NULL
      AND token.signing_custody_wallet_id IS NULL
    GROUP BY token.id
    HAVING COUNT(*) = 1
)
UPDATE issued_tokens token
SET signing_custody_wallet_id = unique_matches.custody_wallet_id
FROM unique_matches
WHERE token.id = unique_matches.token_id
  AND token.status = 'pending'
  AND token.mint_address IS NULL
  AND token.signing_custody_wallet_id IS NULL;

COMMIT;

\echo '=== Issuance exact identity after catch-up ==='
SELECT COUNT(*) AS pending_drafts_without_exact_wallet
FROM issued_tokens
WHERE status = 'pending'
  AND mint_address IS NULL
  AND signing_wallet_id IS NOT NULL
  AND signing_custody_wallet_id IS NULL;

-- Earn withdrawals paid out in another stablecoin (PRO-2846).
--
-- An instant withdrawal can name a `payoutMint`: SDP appends an ExactIn Jupiter
-- swap after the vault exit, in the same transaction, sized to the exit's
-- quote less 10 base units. Proceeds above that stay in the wallet in the
-- deposit token.
--
-- Settlement values a withdrawal by the receiver's deposit-token balance change
-- (`token_amount_settled`, 0103). The swap spends that token inside the same
-- transaction, so the observed change is only the remainder. The swap's input
-- is fixed when the transaction is built, so it is recorded here and added
-- back: `token_amount_settled` = observed change + `payout_swap_input`. What the
-- swap delivered in the payout token is its own observation.
--
-- All columns are nullable and unset on every existing row: a withdrawal
-- without a payout swap is unchanged. Both CHECKs are added NOT VALID, so adding
-- them scans no existing row under the table lock; every row they skip has the
-- new columns NULL and passes, and every write from now on is checked.

-- Keep the strict terms and intent JSON readable by the previous API and worker images:
-- the payout swap review and the request fields that ask for it live beside them.
ALTER TABLE operations ADD COLUMN payout_terms jsonb;
ALTER TABLE operations ADD COLUMN payout_intent jsonb;

ALTER TABLE earn_wallet_transactions
  ADD COLUMN payout_swap_mint TEXT,
  ADD COLUMN payout_swap_input TEXT,
  ADD CONSTRAINT earn_wallet_transactions_payout_swap_check
    CHECK (
      (payout_swap_mint IS NULL AND payout_swap_input IS NULL)
      OR (
        direction = 'withdrawal'
        -- NULL passes a CHECK, so a half-set pair must be refused by name: settlement
        -- would read a mint without its input as a plain withdrawal.
        AND payout_swap_mint IS NOT NULL
        AND payout_swap_input IS NOT NULL
        AND LENGTH(payout_swap_mint) BETWEEN 32 AND 44
        AND LENGTH(payout_swap_input) BETWEEN 1 AND 128
        AND payout_swap_input ~ '^\d+(\.\d+)?$'
        AND payout_swap_input ~ '[1-9]'
      )
    ) NOT VALID;

ALTER TABLE earn_movements
  ADD COLUMN payout_swap_mint TEXT,
  ADD COLUMN payout_swap_input TEXT,
  ADD COLUMN payout_swap_settled TEXT,
  ADD CONSTRAINT earn_movements_payout_swap_check
    CHECK (
      (payout_swap_mint IS NULL AND payout_swap_input IS NULL AND payout_swap_settled IS NULL)
      OR (
        direction = 'withdrawal'
        -- NULL passes a CHECK, so a half-set pair must be refused by name: settlement
        -- would read a mint without its input as a plain withdrawal.
        AND payout_swap_mint IS NOT NULL
        AND payout_swap_input IS NOT NULL
        AND LENGTH(payout_swap_mint) BETWEEN 32 AND 44
        AND LENGTH(payout_swap_input) BETWEEN 1 AND 128
        AND payout_swap_input ~ '^\d+(\.\d+)?$'
        AND payout_swap_input ~ '[1-9]'
        AND (
          payout_swap_settled IS NULL
          OR (
            status = 'finalized'
            AND LENGTH(payout_swap_settled) BETWEEN 1 AND 128
            AND payout_swap_settled ~ '^\d+(\.\d+)?$'
            AND payout_swap_settled ~ '[1-9]'
          )
        )
      )
    ) NOT VALID;

COMMENT ON COLUMN earn_movements.payout_swap_mint IS
  'Stablecoin a withdrawal''s same-transaction swap pays out in. NULL when the withdrawal pays in the deposit token.';
COMMENT ON COLUMN earn_movements.payout_swap_input IS
  'Deposit-token amount the payout swap spends, fixed at build. Settlement adds it to the observed deposit-token change.';
COMMENT ON COLUMN earn_movements.payout_swap_settled IS
  'Observed payout-token amount the swap delivered in the finalized transaction. NULL when not observed.';

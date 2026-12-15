-- ADR 0004, PRO-1939. Both deposit checks keep the signature and scoped
-- identity switch from 0101 and the custody reservations from 0282.
-- Existing payouts count immediately. No movement history is rewritten.
CREATE OR REPLACE FUNCTION earn_vault_deposit_exposure(
    p_environment TEXT,
    p_provider TEXT,
    p_vault_address TEXT
)
RETURNS NUMERIC
LANGUAGE plpgsql STABLE
AS $$
DECLARE
    v_prior_identity TEXT := COALESCE(current_setting('app.tenant_isolation_identity', true), '');
    v_prior_actor    TEXT := COALESCE(current_setting('app.tenant_isolation_actor', true), '');
    v_total          NUMERIC;
BEGIN
    PERFORM set_config('app.tenant_isolation_identity', 'system', true);
    PERFORM set_config('app.tenant_isolation_actor', 'earn:vault-exposure-cap', true);

    -- Inline both reads so each can use its own partial index (0100, 0297).
    WITH vault AS NOT MATERIALIZED (
        SELECT *
          FROM earn_movements
         WHERE environment = p_environment
           AND provider = p_provider
           AND vault_address = p_vault_address
           AND execution_model = 'vault_direct'
    ), flows AS (
        SELECT position_id, denomination AS mint,
               -- An unreadable settlement time keeps this deposit reserved.
               sdp_try_parse_timestamp(settled_at) AS effective_at,
               CASE WHEN provider = 'kamino' AND deposit_receipt_observed_at IS NULL
                    THEN amount_requested
                    ELSE COALESCE(amount_settled, amount_requested)
               END::numeric AS delta
          FROM vault
         WHERE direction = 'deposit'
           AND status IN ('requested', 'submitted', 'confirmed', 'finalized')

        UNION ALL

        -- Only a finalized payout in the position's deposit token counts.
        -- Apply it to deposits settled before the exit began. A slow queue
        -- or a late repair must not spend a later deposit's capacity.
        -- An unreadable clock puts the payout before all deposits, where
        -- it releases nothing. Never substitute the time of a repair.
        SELECT m.position_id, p.token_mint,
               LEAST(
                   COALESCE(sdp_try_parse_timestamp(m.settled_at), '-infinity'),
                   COALESCE(
                       sdp_try_parse_timestamp(COALESCE(q.created_at, m.created_at)),
                       '-infinity'
                   ),
                   -- For provider execution, the movement or queue request
                   -- arrives only after approval. Use the earlier start,
                   -- matching the request signature, never the solver's.
                   CASE WHEN m.custody_wallet_id IS NOT NULL THEN (
                       SELECT MIN(execution.created_at)
                         FROM custody_async_transactions execution
                        WHERE execution.organization_id = m.organization_id
                          AND execution.environment = m.environment
                          AND execution.custody_wallet_id = m.custody_wallet_id
                          AND execution.signature = CASE WHEN q.id IS NULL
                              THEN m.signature ELSE q.creation_signature END
                          AND execution.verification_status = 'verified'
                   ) END
               ),
               -m.token_amount_settled::numeric
          FROM vault m
          JOIN earn_positions p ON p.id = m.position_id
              AND p.environment = m.environment
              AND p.provider = m.provider
              AND p.vault_address = m.vault_address
          LEFT JOIN earn_vault_withdrawal_requests q ON q.id = m.withdrawal_request_id
         WHERE m.direction = 'withdrawal'
           AND m.status = 'finalized'
           AND m.token_amount_settled IS NOT NULL
           -- A solver can pay several requests in one transaction. Require
           -- the individual receipt even if a repair saw a wallet-wide delta.
           AND (m.signed_transaction IS NOT NULL OR (
               q.status = 'fulfilled'
               AND q.position_id = m.position_id
               AND q.token_mint = p.token_mint
               AND q.closing_signature = m.signature
               AND q.assets_paid::numeric = m.token_amount_settled::numeric
           ))
    ), balances AS (
        -- Flooring after each payout is equivalent to taking the largest
        -- sum from any point through today, including the empty sum (0).
        -- Read newest first. Pending deposits and deposits tied with an
        -- exit stay fully reserved even if that exit includes excess yield.
        SELECT position_id, mint,
               SUM(delta) OVER (
                   PARTITION BY position_id, mint
                   ORDER BY effective_at DESC NULLS FIRST, delta DESC
                   ROWS UNBOUNDED PRECEDING
               ) AS net
          FROM flows
    ), positions AS (
        SELECT GREATEST(0, MAX(net)) AS exposure
          FROM balances
         GROUP BY position_id, mint
    )
    SELECT COALESCE(SUM(exposure), 0) INTO v_total FROM positions;

    -- Add reservations after netting. Recording a movement retires its
    -- reservation in the same transaction, so it counts exactly once.
    SELECT v_total + COALESCE(SUM(reservation.amount), 0) INTO v_total
      FROM earn_async_deposit_reservations reservation
      JOIN custody_async_transactions execution ON execution.id = reservation.execution_id
     WHERE reservation.environment = p_environment AND reservation.provider = p_provider
       AND reservation.vault_address = p_vault_address AND reservation.status = 'active'
       AND execution.status NOT IN ('failed','cancelled') AND execution.verification_status <> 'failed';

    PERFORM set_config('app.tenant_isolation_identity', v_prior_identity, true);
    PERFORM set_config('app.tenant_isolation_actor', v_prior_actor, true);
    RETURN v_total;
END
$$;

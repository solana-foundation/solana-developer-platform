/**
 * One movement observed on chain into a project wallet, as `payment_transfers` records it: the
 * deposit sync and payment settlement write the same row, so whichever records it first is the
 * row the other finds (0306), and a payment's row reads like any recorded deposit.
 */
export interface ObservedMovementRecord {
  id: string;
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  walletId: string;
  signature: string;
  instructionIndex: number;
  innerInstructionIndex: number | null;
  sourceAddress: string;
  destinationAddress: string;
  token: string;
  /** Null when a fee the mint withheld cannot be known: listed, never at a guessed amount. */
  amount: string | null;
  slot: number | null;
  /** The network fee the wallet paid, in lamports: 0 when the sender paid it. */
  fee: number | null;
  /** The block time, as the row's `created_at` and `block_time`. */
  occurredAt: string;
}

/**
 * The insert for `movement`. A movement already recorded in the project is skipped by its
 * identity index (0306), so a replay adds nothing, a twin wallet at the same address adds nothing,
 * and two identical transfers in one transaction keep a row each. The contact is the one
 * counterparty in the project with the sender's address; none when the address is unknown or two
 * counterparties share it. With `unlessOwned`, nothing is written while a transfer SDP made holds
 * the signature.
 */
export function observedMovementInsert(
  movement: ObservedMovementRecord,
  options: { unlessOwned: boolean }
): { sql: string; values: unknown[] } {
  const owned = options.unlessOwned
    ? `WHERE NOT EXISTS (
         SELECT 1 FROM payment_transfers made
          WHERE made.organization_id = ? AND made.project_id = ?
            AND made.signature = ? AND made.observed_at IS NULL)`
    : "";
  const sql = `INSERT INTO payment_transfers (
       id, organization_id, project_id, custody_wallet_id, wallet_id, counterparty_id,
       source_address, destination_address, token, amount, type, direction, status,
       ramps_memo, provider_data, signature, slot, block_time, fee,
       observed_at, instruction_index, inner_instruction_index, created_at, updated_at
     )
     SELECT ?, ?, ?, ?, ?,
       (SELECT CASE WHEN COUNT(DISTINCT a.counterparty_id) = 1 THEN MIN(a.counterparty_id) END
          FROM counterparty_accounts a
          JOIN counterparties c ON c.id = a.counterparty_id
           AND c.organization_id = a.organization_id AND c.project_id = a.project_id
         WHERE a.organization_id = ? AND a.project_id = ? AND a.status = 'active'
           AND c.status = 'active' AND a.account_kind = 'crypto_wallet'
           AND COALESCE(a.address, a.details->>'address') = ?),
       ?, ?, ?, ?, 'transfer', 'inbound', 'finalized',
       '{}'::jsonb, '{}'::jsonb, ?, ?, ?, ?,
       now(), ?, ?, ?, sdp_iso_now()
     ${owned}
     ON CONFLICT (project_id, signature, instruction_index, (COALESCE(inner_instruction_index, -1)))
       WHERE observed_at IS NOT NULL
     DO NOTHING`;
  const values: unknown[] = [
    movement.id,
    movement.organizationId,
    movement.projectId,
    movement.custodyWalletId,
    movement.walletId,
    movement.organizationId,
    movement.projectId,
    movement.sourceAddress,
    movement.sourceAddress,
    movement.destinationAddress,
    movement.token,
    movement.amount,
    movement.signature,
    movement.slot,
    movement.occurredAt,
    movement.fee,
    movement.instructionIndex,
    movement.innerInstructionIndex,
    movement.occurredAt,
  ];
  if (options.unlessOwned) {
    values.push(movement.organizationId, movement.projectId, movement.signature);
  }
  return { sql, values };
}

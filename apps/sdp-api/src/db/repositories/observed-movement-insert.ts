/**
 * One movement observed on chain into or out of a project wallet, as `payment_transfers` records
 * it: the deposit sync and payment settlement write the same row, so whichever records it first is
 * the row the other finds (0306), and a payment's row reads like any recorded deposit.
 */
export interface ObservedMovementRecord {
  id: string;
  /**
   * `inbound` into the wallet, or `outbound` from it to an address outside the project. A move
   * between two of the project's wallets is recorded once, inbound, by the receiving wallet: an
   * outbound movement into an active wallet of the project is not written.
   */
  direction: "inbound" | "outbound";
  /**
   * For an outbound movement: the receiving wallet's own sync records it (`toWalletAddress`), so
   * nothing is written for it here when the destination is an active wallet of the project.
   */
  receiverRecords?: boolean;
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

/** The status a recorded deposit is written at: it is read from finalized history. */
export const OBSERVED_DEPOSIT_STATUS = "finalized" as const;

/**
 * The insert for `movement` (`observedMovementsInsert` of one).
 */
export function observedMovementInsert(
  movement: ObservedMovementRecord,
  options: { unlessOwned: boolean }
): { sql: string; values: unknown[] } {
  return observedMovementsInsert([movement], options);
}

/** One movement's values, in `MOVEMENT_COLUMNS` order; integers cast, since VALUES infers text. */
const MOVEMENT_ROW =
  "(?, ?, ?::boolean, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::integer, ?, ?::integer, ?::integer, ?::integer)";
const MOVEMENT_COLUMNS = `id, direction, receiver_records, organization_id, project_id, custody_wallet_id, wallet_id,
       source_address, destination_address, token, amount, signature, slot, occurred_at, fee,
       instruction_index, inner_instruction_index`;

/**
 * One insert for every movement in `movements`. A movement already recorded in the project is
 * skipped by its identity index (0306), so a replay adds nothing, a twin wallet at the same
 * address adds nothing, and two identical transfers in one transaction keep a row each. The
 * contact is the one counterparty in the project with the other side's address (the sender's for
 * an inbound movement, the recipient's for an outbound one); none when the address is unknown or
 * two counterparties share it. An outbound movement into an active wallet of the project (or the
 * wallet itself) that the receiving wallet's sync records (`receiverRecords`) is not written: that
 * sync records it, inbound, so the move is one row whichever wallet is read first. One it would
 * not record (into a token account of the wallet that is not its associated one) is written
 * here, outbound, and reads as an internal transfer too. With `unlessOwned`, nothing is written for a movement
 * while a transfer SDP made holds its signature.
 */
export function observedMovementsInsert(
  movements: readonly ObservedMovementRecord[],
  options: { unlessOwned: boolean }
): { sql: string; values: unknown[] } {
  if (movements.length === 0) throw new Error("observedMovementsInsert needs a movement");
  const owned = options.unlessOwned
    ? `AND NOT EXISTS (
         SELECT 1 FROM payment_transfers made
          WHERE made.organization_id = v.organization_id AND made.project_id = v.project_id
            AND made.signature = v.signature AND made.observed_at IS NULL)`
    : "";
  const sql = `INSERT INTO payment_transfers (
       id, organization_id, project_id, custody_wallet_id, wallet_id, counterparty_id,
       source_address, destination_address, token, amount, type, direction, status,
       ramps_memo, provider_data, signature, slot, block_time, fee,
       observed_at, instruction_index, inner_instruction_index, created_at, updated_at
     )
     SELECT v.id, v.organization_id, v.project_id, v.custody_wallet_id, v.wallet_id,
       (SELECT CASE WHEN COUNT(DISTINCT a.counterparty_id) = 1 THEN MIN(a.counterparty_id) END
          FROM counterparty_accounts a
          JOIN counterparties c ON c.id = a.counterparty_id
           AND c.organization_id = a.organization_id AND c.project_id = a.project_id
         WHERE a.organization_id = v.organization_id AND a.project_id = v.project_id
           AND a.status = 'active' AND c.status = 'active' AND a.account_kind = 'crypto_wallet'
           AND COALESCE(a.address, a.details->>'address') =
               CASE v.direction WHEN 'inbound' THEN v.source_address ELSE v.destination_address END),
       v.source_address, v.destination_address, v.token, v.amount, 'transfer', v.direction,
       '${OBSERVED_DEPOSIT_STATUS}', '{}'::jsonb, '{}'::jsonb, v.signature, v.slot, v.occurred_at, v.fee,
       now(), v.instruction_index, v.inner_instruction_index, v.occurred_at, sdp_iso_now()
       FROM (VALUES ${movements.map(() => MOVEMENT_ROW).join(", ")}) AS v(${MOVEMENT_COLUMNS})
      WHERE (v.direction = 'inbound' OR NOT v.receiver_records OR NOT EXISTS (
              SELECT 1 FROM custody_wallets cw
               WHERE cw.organization_id = v.organization_id AND cw.project_id = v.project_id
                 AND cw.status = 'active' AND cw.public_key = v.destination_address))
     ${owned}
     ON CONFLICT (project_id, signature, instruction_index, (COALESCE(inner_instruction_index, -1)))
       WHERE observed_at IS NOT NULL
     DO NOTHING`;
  const values = movements.flatMap((movement) => [
    movement.id,
    movement.direction,
    movement.receiverRecords === true,
    movement.organizationId,
    movement.projectId,
    movement.custodyWalletId,
    movement.walletId,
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
  ]);
  return { sql, values };
}

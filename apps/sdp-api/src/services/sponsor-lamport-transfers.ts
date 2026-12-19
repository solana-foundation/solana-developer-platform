import { FeePaymentError } from "@sdp/fee-payment/port";
import type { MovementId } from "@sdp/types/movements";
import {
  type Address,
  getCompiledTransactionMessageDecoder,
  type ReadonlyUint8Array,
  type Transaction,
} from "@solana/kit";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SYSTEM_TRANSFER = 2;
const SYSTEM_TRANSFER_WITH_SEED = 11;

/**
 * The movements whose builders prefund owner rent from the sponsor: a Veda first deposit's
 * AllowedUser record and a queued request's accounts (Veda's queue, Hastra's par request).
 * Each program charges the owner, so the sponsor sends the owner that rent first.
 */
const PREFUND_MOVEMENTS: ReadonlySet<MovementId> = new Set([
  "earn.deposit",
  "earn.queued_withdraw_request",
]);

/**
 * The largest prefund SDP builds is Veda's first queue request: 1,009,400 lamports for its
 * 16- and 120-byte accounts at mainnet rent on 2026-12-18. Kora's `max_allowed_lamports`
 * still caps the transaction's whole fee-payer outflow.
 */
export const SPONSOR_PREFUND_MAX_LAMPORTS = 1_500_000n;

function refuse(reason: string): never {
  throw new FeePaymentError(`Sponsored transaction refused: ${reason}`, "PROVIDER_REJECTED");
}

function readU32(data: ReadonlyUint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true);
}

function readU64(data: ReadonlyUint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

interface CompiledInstruction {
  program: number;
  accounts: readonly number[];
  data: ReadonlyUint8Array;
}

/** Legacy and v0 messages list instructions whole; v1 splits headers from payloads. */
function compiledInstructions(
  message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>
): CompiledInstruction[] {
  if (message.version === 1) {
    return message.instructionHeaders.map((header, index) => ({
      program: header.programAccountIndex,
      accounts: message.instructionPayloads[index]?.instructionAccountIndices ?? [],
      data: message.instructionPayloads[index]?.instructionData ?? new Uint8Array(),
    }));
  }
  return message.instructions.map((instruction) => ({
    program: instruction.programAddressIndex,
    accounts: instruction.accountIndices ?? [],
    data: instruction.data ?? new Uint8Array(),
  }));
}

/**
 * Mainnet Kora lets its fee payer send SOL so these prefunds can run. This narrows that to the
 * prefund shape before SDP asks Kora to sign: at most one top-level System transfer from the
 * sponsor, on a prefunding movement, to another signer of the transaction (the owner), and no
 * more than `SPONSOR_PREFUND_MAX_LAMPORTS`. Nothing else may move the sponsor's lamports
 * through the System program by transfer.
 */
export function assertSponsorLamportTransfers(params: {
  transaction: Transaction;
  sponsor: Address;
  movement: MovementId;
}): void {
  const message = getCompiledTransactionMessageDecoder().decode(params.transaction.messageBytes);
  const accounts = message.staticAccounts;
  const signerCount = message.header.numSignerAccounts;
  let transfers = 0;
  for (const instruction of compiledInstructions(message)) {
    if (accounts[instruction.program] !== SYSTEM_PROGRAM) continue;
    const indices = instruction.accounts;
    const named = indices.map((index) => accounts[index]);
    if (!named.includes(params.sponsor)) continue;
    const data = instruction.data;
    if (data.length < 4) continue;
    const kind = readU32(data, 0);
    if (kind === SYSTEM_TRANSFER_WITH_SEED) refuse("the sponsor cannot fund a seeded transfer");
    if (kind !== SYSTEM_TRANSFER || named[0] !== params.sponsor) continue;
    transfers += 1;
    if (transfers > 1) refuse("more than one transfer from the sponsor");
    if (!PREFUND_MOVEMENTS.has(params.movement))
      refuse(`${params.movement} cannot carry a transfer from the sponsor`);
    if (data.length !== 12) refuse("malformed transfer from the sponsor");
    const destinationIndex = indices[1];
    if (
      destinationIndex === undefined ||
      destinationIndex >= signerCount ||
      accounts[destinationIndex] === params.sponsor
    )
      refuse("a transfer from the sponsor must go to a signer of the transaction");
    if (readU64(data, 4) > SPONSOR_PREFUND_MAX_LAMPORTS)
      refuse("transfer from the sponsor exceeds the prefund cap");
  }
}

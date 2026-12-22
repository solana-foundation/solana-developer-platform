import { FeePaymentError } from "@sdp/fee-payment/port";
import type { MovementId } from "@sdp/types/movements";
import type { EarnProviderId } from "@sdp/types/provider-access";
import {
  type Address,
  getCompiledTransactionMessageDecoder,
  type ReadonlyUint8Array,
  type Transaction,
} from "@solana/kit";
import {
  getTransferSolInstructionDataDecoder,
  identifySystemInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from "@solana-program/system";

/**
 * The movements whose builders prefund owner rent from the sponsor: a Veda first deposit's
 * AllowedUser record and a queued request's accounts (Veda's queue, Hastra's par request).
 * Each program charges the owner, so the sponsor sends the owner that rent first.
 */
const PREFUND_MOVEMENTS: ReadonlySet<MovementId> = new Set([
  "earn.deposit",
  "earn.queued_withdraw_request",
]);

/** The Earn providers whose builders prefund owner rent; no other provider may carry one. */
export const PREFUND_PROVIDERS: ReadonlySet<EarnProviderId> = new Set(["veda", "hastra"]);

/**
 * Who a sponsored transaction may prefund, fixed when the sponsor is created: the movement's
 * provider and the custody wallet that owns it. Without a grant the sponsor sends no SOL.
 */
export interface SponsorPrefundGrant {
  provider: EarnProviderId;
  owner: Address;
}

/**
 * The largest prefund SDP builds is Veda's first queue request: 1,009,400 lamports for its
 * 16- and 120-byte accounts at mainnet rent on 2026-12-18. Kora's `max_allowed_lamports`
 * still caps the transaction's whole fee-payer outflow.
 */
export const SPONSOR_PREFUND_MAX_LAMPORTS = 1_500_000n;

function refuse(reason: string): never {
  throw new FeePaymentError(`Sponsored transaction refused: ${reason}`, "PROVIDER_REJECTED");
}

interface CompiledInstruction {
  program: number;
  accounts: readonly number[];
  data: ReadonlyUint8Array;
}

/**
 * Legacy and v0 messages list instructions whole; v1 splits headers from payloads. Kit's
 * `getInstructionsFromCompiledTransactionMessage` would also resolve lookup-table accounts,
 * which the waist has not loaded; a sponsor transfer names only static accounts (its source
 * signs), so indices stay unresolved here.
 */
function compiledInstructions(
  message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>
): CompiledInstruction[] {
  if (message.version === 1) {
    const { instructionHeaders, instructionPayloads } = message;
    if (instructionHeaders.length !== instructionPayloads.length)
      refuse("instruction headers and payloads do not match");
    return instructionHeaders.map((header, index) => {
      const payload = instructionPayloads[index];
      if (payload === undefined) refuse("an instruction has no payload");
      return {
        program: header.programAccountIndex,
        accounts: payload.instructionAccountIndices,
        data: payload.instructionData,
      };
    });
  }
  return message.instructions.map((instruction) => ({
    program: instruction.programAddressIndex,
    accounts: instruction.accountIndices ?? [],
    data: instruction.data ?? new Uint8Array(),
  }));
}

/** A System instruction the decoder cannot name is refused, not skipped. */
function systemInstruction(data: ReadonlyUint8Array): SystemInstruction {
  try {
    return identifySystemInstruction({ data });
  } catch {
    refuse("unrecognized System instruction naming the sponsor");
  }
}

function transferLamports(data: ReadonlyUint8Array): bigint {
  try {
    return getTransferSolInstructionDataDecoder().decode(data).amount;
  } catch {
    refuse("malformed transfer from the sponsor");
  }
}

/**
 * Mainnet Kora lets its fee payer send SOL so these prefunds can run. This narrows that to the
 * prefund shape before SDP asks Kora to sign: at most one top-level System transfer from the
 * sponsor, on a prefunding movement of a prefunding provider, to the granted owner, who must
 * sign, and no more than `SPONSOR_PREFUND_MAX_LAMPORTS`. Nothing else may move the sponsor's lamports
 * through the System program by transfer.
 */
export function assertSponsorLamportTransfers(params: {
  transaction: Transaction;
  sponsor: Address;
  movement: MovementId;
  prefund: SponsorPrefundGrant | null;
}): void {
  const message = getCompiledTransactionMessageDecoder().decode(params.transaction.messageBytes);
  const accounts = message.staticAccounts;
  const signerCount = message.header.numSignerAccounts;
  let transfers = 0;
  for (const instruction of compiledInstructions(message)) {
    if (accounts[instruction.program] !== SYSTEM_PROGRAM_ADDRESS) continue;
    const indices = instruction.accounts;
    const named = indices.map((index) => accounts[index]);
    if (!named.includes(params.sponsor)) continue;
    const kind = systemInstruction(instruction.data);
    if (kind === SystemInstruction.TransferSolWithSeed)
      refuse("the sponsor cannot fund a seeded transfer");
    if (kind !== SystemInstruction.TransferSol || named[0] !== params.sponsor) continue;
    transfers += 1;
    if (transfers > 1) refuse("more than one transfer from the sponsor");
    if (!PREFUND_MOVEMENTS.has(params.movement))
      refuse(`${params.movement} cannot carry a transfer from the sponsor`);
    if (params.prefund === null || !PREFUND_PROVIDERS.has(params.prefund.provider))
      refuse("this sponsorship grants no prefund");
    const destinationIndex = indices[1];
    if (
      destinationIndex === undefined ||
      destinationIndex >= signerCount ||
      accounts[destinationIndex] !== params.prefund.owner
    )
      refuse("a transfer from the sponsor must go to the signing owner it was granted for");
    if (transferLamports(instruction.data) > SPONSOR_PREFUND_MAX_LAMPORTS)
      refuse("transfer from the sponsor exceeds the prefund cap");
  }
}

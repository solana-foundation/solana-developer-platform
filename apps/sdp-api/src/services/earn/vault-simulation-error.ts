/**
 * Translate a Solana `TransactionError` from vault execution into a sentence a
 * dashboard user can act on.
 *
 * The chain answers with bare variants (`"AccountNotFound"`,
 * `{ InstructionError: [1, { Custom: 6001 }] }`) that surface verbatim in the
 * deposit/withdraw modal, where "AccountNotFound" reads as a mystery rather
 * than "your wallet has no SOL". The raw variant is returned BESIDE the prose
 * (`raw`), in the same quoted-JSON form the old messages carried inline, so
 * callers put it where operators look (API `details`, structured logs) and a
 * customer never reads `({"InstructionError":[1,{"Custom":101}]})` in a modal.
 *
 * A `Custom` code is translated three ways, most specific first: Anchor's
 * framework codes (100–5000) from a pinned table, because "code 101" is a
 * program that does not recognise the instruction, not a vault refusal; the
 * failing program's own `AnchorError occurred. Error Code: … Error Message: …`
 * log line, which names a provider-defined code (6000+) in the provider's own
 * words; and, with neither, the bare code.
 *
 * Wording depends on who pays the fee when the caller knows: the fee-payer
 * failures name the customer's wallet under `wallet-pays`, SDP's sponsor
 * under `sponsored`, and the partner's named wallet under `caller-provided`,
 * because telling a customer to fund their wallet when someone else's fee
 * wallet is broke sends them fixing the wrong thing. Callers that don't know
 * the fee mode (e.g. the reconciler describing a landed failure) omit it and
 * get neutral wording.
 *
 * Callers holding simulation LOGS pass them too: an `InstructionError` variant
 * alone can be unreadable — `Custom: 1` is the System program's "insufficient
 * lamports", the Token program's "insufficient funds" and every non-Anchor
 * program's own code, all at once — while the failing program's log line names
 * the actual failure. Same precedent as the slippage markers in
 * vault-intent-execution.service.ts.
 */

import { safeStringify } from "@sdp/solana/token-2022.utils";
import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import { assertNever } from "@sdp/types/payments";
import {
  isSolanaError,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
  SOLANA_ERROR__TRANSACTION_ERROR__INVALID_ACCOUNT_FOR_FEE,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { z } from "zod";
import { ANCHOR_FRAMEWORK_ERRORS } from "./anchor-framework-errors";

/** The cluster's own variant name for a blockhash it does not know. */
const BLOCKHASH_NOT_FOUND_VARIANT = "BlockhashNotFound";

/**
 * The slice of `VaultFeeMode` (vault-sponsorship.ts) the wording needs: the
 * kind, plus the ADDRESS for a caller-provided payer so the prose can name
 * the wallet that is actually short. Any full `VaultFeeMode` is assignable.
 */
export const vaultFeeAttributionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sponsored") }),
  z.object({ kind: z.literal("wallet-pays") }),
  z.object({ kind: z.literal("provider-executed") }),
  z.object({ kind: z.literal("caller-provided"), feePayer: z.string() }),
]);
export type VaultFeeAttribution = z.infer<typeof vaultFeeAttributionSchema>;

const simulationRefusalSchema = z.discriminatedUnion("reason", [
  z.object({
    reason: z.literal(EARN_PREPARATION_REFUSAL.sol),
    payer: z.enum(["owner", "feePayer"]).optional(),
    feePayer: z.string().optional(),
    shortfall: z.string().optional(),
  }),
  z.object({
    reason: z.literal(EARN_PREPARATION_REFUSAL.tokens),
    mint: z.string(),
    cause: z.literal("missing_token_account").optional(),
  }),
  z.object({ reason: z.literal(EARN_PREPARATION_REFUSAL.depositLimit) }),
  z.object({ reason: z.literal(EARN_PREPARATION_REFUSAL.provider) }),
]);
type SimulationRefusal = z.infer<typeof simulationRefusalSchema>;

export interface VaultSimulationVerdict {
  /** Only set when the simulation identifies a specific, actionable refusal. */
  refusal?: SimulationRefusal;
  /** The reason for the failure, without the operation prefix. */
  message: string;
  /** The message already explains the operation and can stand on its own. */
  standalone?: true;
  /**
   * The chain's own `TransactionError`, quoted-JSON, capped at 2000 chars: the
   * value an operator greps saved logs for. Callers place it in API `details`
   * or a structured log, never in prose.
   */
  raw: string;
  /**
   * "sponsor" when the failure is SDP's operational problem rather than the
   * caller's, so callers surface it as a 5xx instead of a caller-fault 400 a
   * client would treat as permanent.
   */
  fault: "caller" | "sponsor";
  /**
   * Present on every sponsor fault, because the two flavours retry
   * differently: "balance" means SDP's sponsor wallet itself came up short (a
   * refill genuinely clears it, so "retry shortly" is honest), while
   * "prefund" means a program charged the WALLET rent the plan should have
   * pre-funded: a plan defect no retry clears (see the Veda allowed-user
   * prefund in @sdp/veda). Blaming the sponsor's balance for the second
   * flavour is exactly the misattribution this field exists to prevent.
   */
  sponsorCause?: "balance" | "prefund";
}

/**
 * The `details` a simulation refusal carries: the chain's raw variant under
 * `simulation`, so an operator can grep the API response for it while the
 * customer reads only the sentence. Absent when the plan never reached the
 * chain (`raw` undefined), so no caller has to special-case that.
 */
export function rawSimulationDetails(
  raw: string | undefined,
  refusal?: SimulationRefusal
): Record<string, unknown> | undefined {
  return raw === undefined ? refusal : { simulation: raw, ...refusal };
}

function solRefusal(
  fee: VaultFeeAttribution | undefined,
  shortfall?: string
): SimulationRefusal | undefined {
  const reason = EARN_PREPARATION_REFUSAL.sol;
  const amount = shortfall === undefined ? undefined : { shortfall };
  switch (fee?.kind) {
    case "sponsored":
      return undefined;
    case "caller-provided":
      return { reason, payer: "feePayer", feePayer: fee.feePayer, ...amount };
    case "wallet-pays":
    case "provider-executed":
      return { reason, payer: "owner", ...amount };
    case undefined:
      return { reason, ...amount };
    default:
      return assertNever(fee);
  }
}

/** A verdict before `raw` is attached; what the internal describers return. */
type VaultSimulationVerdictBody = Omit<VaultSimulationVerdict, "raw">;

function stringifyRaw(cause: unknown): string {
  let out: string | undefined;
  try {
    // JSON.stringify returns undefined for undefined/symbol/function inputs.
    out = safeStringify(cause);
  } catch {
    out = undefined;
  }
  return (out ?? String(cause)).slice(0, 2000);
}

/** "WouldExceedMaxAccountCostLimit" -> "would exceed max account cost limit" */
function humanizeVariantName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
}

const INSTRUCTION_ERROR_DETAILS = new Map<string, string>([
  ["InsufficientFunds", "an account did not hold enough funds"],
  ["UninitializedAccount", "an account it needs has not been initialized"],
  ["AccountNotRentExempt", "an account would be left below the rent-exempt minimum"],
  ["InvalidAccountData", "an account held data the program did not expect"],
  ["MissingRequiredSignature", "a required signature was missing"],
]);

/**
 * The System program's log inside a failed account creation or transfer:
 * `Transfer: insufficient lamports <have>, need <need>`. In a vault plan this
 * is a rent source coming up short on an account the transaction creates —
 * the failure the bare variant renders as `Custom: 1`.
 */
const INSUFFICIENT_LAMPORTS_LOG = /Transfer: insufficient lamports (\d+), need (\d+)/;

/** The SPL Token processors' log for a transfer exceeding the balance. */
const INSUFFICIENT_TOKENS_LOG = "Error: insufficient funds";

/**
 * Whether a failed simulation moved more tokens than an account held. On an instant
 * withdrawal that is most often the vault without enough of the asset it pays out.
 */
export function ranTokenAccountShort(logs: readonly string[]): boolean {
  return logs.some((line) => line.includes(INSUFFICIENT_TOKENS_LOG));
}

/** `Program <address> invoke [1]` — a TOP-LEVEL instruction entering. */
const TOP_LEVEL_INVOKE_LOG = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[1\]$/;

/**
 * The top-level program whose instruction ran a token account short: the nearest
 * `invoke [1]` frame before the shortfall line. Undefined without a shortfall or a frame.
 */
export function tokenShortfallProgram(logs: readonly string[]): string | undefined {
  const at = logs.findIndex((line) => line.includes(INSUFFICIENT_TOKENS_LOG));
  if (at < 0) return undefined;
  for (let index = at; index >= 0; index -= 1) {
    const match = TOP_LEVEL_INVOKE_LOG.exec(logs[index] ?? "");
    if (match) return match[1];
  }
  return undefined;
}

interface RentShortfall {
  lamports: bigint;
  /**
   * The top-level program whose instruction the shortfall happened inside:
   * the nearest preceding `invoke [1]` frame. It decides WHOSE money was
   * short: a top-level ATA create's funding payer and a top-level System
   * transfer's source are chosen by the PLAN (the sponsor under sponsorship,
   * via the providers' payer swap and the allowed-user prefund), while a
   * shortfall inside any other program is that program moving lamports from
   * an account IT names: for the vault programs SDP fronts, the depositing
   * wallet, which no transaction-level sponsorship can reach. Undefined when
   * the logs carry no top-level frame (e.g. a truncated tail).
   */
  topLevelProgram: string | undefined;
}

function rentShortfall(logs: readonly string[]): RentShortfall | undefined {
  for (const [index, line] of logs.entries()) {
    const match = INSUFFICIENT_LAMPORTS_LOG.exec(line);
    if (!match) continue;
    let lamports: bigint;
    try {
      lamports = BigInt(match[2] as string) - BigInt(match[1] as string);
    } catch {
      return undefined;
    }
    if (lamports <= 0n) return undefined;
    for (let frame = index - 1; frame >= 0; frame -= 1) {
      const invoke = TOP_LEVEL_INVOKE_LOG.exec(logs[frame] as string);
      if (invoke) return { lamports, topLevelProgram: invoke[1] as string };
    }
    return { lamports, topLevelProgram: undefined };
  }
  return undefined;
}

/** `1918899n` → `"0.001918899"`, trailing zeros trimmed. */
function formatSol(lamports: bigint): string {
  const digits = lamports.toString().padStart(10, "0");
  const whole = digits.slice(0, -9);
  const fraction = digits.slice(-9).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

/**
 * A sharper verdict than the `InstructionError` variant alone can give, read
 * from the failing program's own logs. Only ever REFINES — when no known log
 * signature matches, the caller falls through to the variant-based wording.
 */
function describeInstructionFailureFromLogs(
  logs: readonly string[],
  fee?: VaultFeeAttribution
): VaultSimulationVerdictBody | undefined {
  const shortfall = rentShortfall(logs);
  if (shortfall !== undefined) {
    const sol = formatSol(shortfall.lamports);
    const insideAtaCreate = shortfall.topLevelProgram === ASSOCIATED_TOKEN_PROGRAM_ADDRESS;
    // A shortfall in a TOP-LEVEL System instruction is a transfer the PLAN
    // authored, whose source the plan chose: under sponsorship that is the
    // sponsor itself running short on the allowed-user prefund it fronts, a
    // refillable balance problem, never a missing prefund. Only a shortfall
    // inside a NON-System, non-ATA program is that program spending an
    // account the plan could not redirect.
    const insidePlanTransfer = shortfall.topLevelProgram === SYSTEM_PROGRAM_ADDRESS;
    // Words matched to the failing frame: only the ATA program's create is
    // known to make a TOKEN account; other programs create their own records
    // (Veda's per-user AllowedUser, for one) with the payer as funder rather
    // than creator, and an unattributable frame gets the neutral phrase.
    let created: string;
    let callerPhrase: string;
    if (insideAtaCreate) {
      created = "a token account this transaction creates";
      callerPhrase = "to create a token account this transaction needs";
    } else if (insidePlanTransfer || shortfall.topLevelProgram === undefined) {
      created = "an account this transaction creates";
      callerPhrase = "to create an account this transaction needs";
    } else {
      created = "an account the vault program creates on first use";
      callerPhrase = "to fund an account the vault program creates on first use";
    }
    if (fee?.kind === "sponsored") {
      // Post-PRO-1736 the sponsor funds rent alongside the fee, but only the
      // rent the PLAN charges it: the ATA creates (payer-swapped by the
      // provider) and its own top-level prefund transfer. A shortfall inside
      // any OTHER program is that program spending the WALLET's lamports,
      // which the plan should have pre-funded and did not: still SDP's
      // fault, but a plan defect, not a broke sponsor. The two must not
      // share a message, because "sponsor balance" sends operators refilling
      // a wallet that is fine.
      if (insideAtaCreate || insidePlanTransfer || shortfall.topLevelProgram === undefined) {
        return {
          message:
            `SDP's fee sponsor could not fund the rent for ${created} ` +
            `(${sol} SOL short). This is a problem on SDP's side, ` +
            `not with the wallet.`,
          fault: "sponsor",
          sponsorCause: "balance",
        };
      }
      return {
        message:
          `the vault program charges the wallet rent for an account it creates on first use, ` +
          `and this movement did not pre-fund the wallet for it (${sol} SOL short). This is ` +
          `an SDP-side plan defect, not the sponsor's balance and not the wallet.`,
        fault: "sponsor",
        sponsorCause: "prefund",
      };
    }
    if (fee?.kind === "caller-provided") {
      // The caller named this fee payer, and the plan charges it exactly the
      // rent the plan itself authors (the ATA creates via the providers' payer
      // swap, the allowed-user prefund transfer), so those frames are the
      // caller's wallet to fund — and the prose must name THAT wallet: telling
      // the end user to fund their own wallet when the partner's fee wallet is
      // broke misdirects them. A shortfall inside any OTHER program is rent
      // the plan should have pre-funded and did not: the same SDP-side plan
      // defect as under sponsorship, which no fee-payer top-up clears.
      if (insideAtaCreate || insidePlanTransfer || shortfall.topLevelProgram === undefined) {
        return {
          message:
            `the provided fee payer (${fee.feePayer}) does not hold enough SOL ` +
            `${callerPhrase}: rent requires ${sol} more SOL. ` +
            `Fund the fee payer and retry.`,
          refusal: shortfall.topLevelProgram === undefined ? undefined : solRefusal(fee, sol),
          fault: "caller",
        };
      }
      return {
        message:
          `the vault program charges the wallet rent for an account it creates on first use, ` +
          `and this movement did not pre-fund the wallet for it (${sol} SOL short). This is ` +
          `an SDP-side plan defect, not the provided fee payer's balance and not the wallet.`,
        fault: "sponsor",
        sponsorCause: "prefund",
      };
    }
    const noun = fee === undefined ? "the rent payer" : "the wallet";
    const remedy =
      fee === undefined
        ? "It needs SOL before this can be retried."
        : "Send SOL to the wallet and retry.";
    return {
      message:
        `${noun} does not hold enough SOL ${callerPhrase}: ` +
        `rent requires ${sol} more SOL. ${remedy}`,
      refusal: solRefusal(fee, sol),
      fault: "caller",
    };
  }
  if (ranTokenAccountShort(logs)) {
    return {
      message:
        "a token account does not hold enough tokens for this transaction. " +
        "Check the token balance for the failing transfer.",
      fault: "caller",
    };
  }
  return undefined;
}

/**
 * `Program log: AnchorError occurred. Error Code: SlippageExceeded. Error
 * Number: 6000. Error Message: Slippage tolerance exceeded.` — also the
 * `AnchorError thrown in …` and `AnchorError caused by account: …` prefixes
 * Anchor uses for the same line. The program's own words for its own code.
 */
const ANCHOR_ERROR_LOG =
  /AnchorError .*?Error Code: (\w+)\. Error Number: (\d+)\. Error Message: (.+?)\.?\s*$/;

function anchorErrorFromLogs(
  logs: readonly string[],
  code: number
): { name: string; message: string } | undefined {
  for (const line of logs) {
    const match = ANCHOR_ERROR_LOG.exec(line);
    if (!match) continue;
    const [, name, codeText, message] = match;
    if (name !== undefined && message !== undefined && Number(codeText) === code)
      return { name, message };
  }
  return undefined;
}

// Production Kit messages contain only numeric codes. Keep the code even for
// causes we don't name, and never send the RPC's free-form logs to telemetry.
const PREFLIGHT_CAUSES = new Map<number, string>([
  [SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND, "AccountNotFound"],
  [SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED, "AlreadyProcessed"],
  [SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND, BLOCKHASH_NOT_FOUND_VARIANT],
  [SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE, "InsufficientFundsForFee"],
  [SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT, "InsufficientFundsForRent"],
  [SOLANA_ERROR__TRANSACTION_ERROR__INVALID_ACCOUNT_FOR_FEE, "InvalidAccountForFee"],
]);

/** Only a typed preflight refusal tells us this particular send was rejected. */
export function vaultPreflightDetails(error: unknown) {
  if (
    !isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)
  )
    return null;
  const rpcCode = error.context.__code;
  const cause = error.cause;
  if (!isSolanaError(cause)) return { rpcCode };
  const causeCode = cause.context.__code;
  if (isSolanaError(cause, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) {
    const { index, code } = cause.context;
    const logs = error.context.logs;
    return {
      rpcCode,
      causeCode,
      causeName: "InstructionError",
      instructionIndex: index,
      programErrorCode: code,
      programErrorName:
        ANCHOR_FRAMEWORK_ERRORS.get(code)?.name ?? (logs && anchorErrorFromLogs(logs, code)?.name),
    };
  }
  return {
    rpcCode,
    causeCode,
    causeName: PREFLIGHT_CAUSES.get(causeCode),
    instructionIndex: "index" in cause.context ? cause.context.index : undefined,
  };
}

/**
 * One sentence for a `Custom` program error code, most specific source first:
 * the pinned Anchor framework table, then the program's own AnchorError log
 * line, then the bare code. The Anchor name and number stay in parentheses so
 * an operator can still search for them; the sentence in front is for the
 * customer.
 */
function describeCustomProgramError(
  code: number,
  own: ReturnType<typeof anchorErrorFromLogs>
): string {
  const framework = ANCHOR_FRAMEWORK_ERRORS.get(code);
  if (framework) {
    const tag = `Anchor ${framework.name}, code ${code}`;
    // Only 101 means "no such instruction on this build": 100 is a missing
    // discriminator and 102/103 are (de)serialization failures, which point at
    // the instruction DATA, not at the deployed program's age.
    if (code === 101) {
      return (
        `the program on this cluster does not recognize this instruction (${tag}). ` +
        "The deployed program is an older build than this integration expects"
      );
    }
    if (code < 1000) {
      return `the program could not read this instruction: ${framework.message} (${tag})`;
    }
    if (code >= 2000 && code < 3000) {
      return `the program's account constraints rejected the transaction: ${framework.message} (${tag})`;
    }
    if (code >= 3000 && code < 4000) {
      return `the program rejected an account it was given: ${framework.message} (${tag})`;
    }
    return `the program failed inside its framework: ${framework.message} (${tag})`;
  }
  if (own) return `the program refused it: ${own.message} (${own.name}, code ${code})`;
  return `the program rejected it with error code ${code}`;
}

// Kit returns integers as numbers, bigints or decimal strings. Solana
// encodes instruction and account indices as u8 and program errors as u32.
const rpcUint32 = z
  .union([z.number(), z.bigint(), z.string().regex(/^\d+$/)])
  .transform(Number)
  .pipe(z.uint32());
export const rpcIndex = rpcUint32.refine((value) => value <= 255);
// RPC instruction errors have no shared discriminator. The payload is
// either a variant name or a single externally tagged value.
const instructionDetail = z
  .string()
  .or(z.strictObject({ Custom: rpcUint32 }))
  .or(z.strictObject({ BorshIoError: z.string() }));
export const instructionFailure = z.tuple([rpcIndex, instructionDetail]);
const simulationError = z.string().or(
  z.object({
    InstructionError: z
      .unknown()
      .transform((payload) => instructionFailure.safeParse(payload))
      .optional(),
    InsufficientFundsForRent: z.object({ account_index: rpcIndex }).optional(),
  })
);

function describeInstructionFailure(
  [index, detail]: z.infer<typeof instructionFailure>,
  logs: readonly string[]
): VaultSimulationVerdictBody {
  const rejected = (reason: string): VaultSimulationVerdictBody => ({
    fault: "caller",
    message: `instruction at index ${index} was rejected: ${reason}`,
  });
  const amountRefusal = (message: string): VaultSimulationVerdictBody => ({
    fault: "caller",
    refusal: { reason: EARN_PREPARATION_REFUSAL.provider },
    standalone: true,
    message,
  });
  if (typeof detail === "string") {
    return rejected(
      INSTRUCTION_ERROR_DETAILS.get(detail) ?? `it failed with ${humanizeVariantName(detail)}`
    );
  }
  if ("BorshIoError" in detail) {
    return rejected(`the program could not decode its input (${detail.BorshIoError})`);
  }
  const code = detail.Custom;
  // State can change between quote and simulation. Match the failed
  // instruction's code before using a name, and never repeat a stale limit.
  const own = anchorErrorFromLogs(logs, code);
  switch (own?.name) {
    case "VaultDepositCapReached":
    case "DepositExceedsCap":
      return {
        ...amountRefusal(
          "This deposit exceeds the vault cap. Try a smaller amount or wait for capacity."
        ),
        refusal: { reason: EARN_PREPARATION_REFUSAL.depositLimit },
      };
    case "DepositAmountBelowMinimum":
      return amountRefusal("This deposit is below the vault minimum.");
    // biome-ignore lint/security/noSecrets: public Kamino Anchor error name.
    case "WithdrawAmountBelowMinimum":
      return amountRefusal(
        "This withdrawal doesn’t meet the vault minimum. Try a different amount."
      );
    // biome-ignore lint/security/noSecrets: public Kamino Anchor error name.
    case "WithdrawAmountLessThanWithdrawalPenalty":
      return amountRefusal("Nothing remains after fees. Try a larger amount.");
    case "CannotWithdrawZeroLamports":
      return amountRefusal("This withdrawal rounds to zero. Try a larger amount.");
    default:
      return rejected(describeCustomProgramError(code, own));
  }
}

/** Who to name, what to suggest, and whose fault a fee-payer failure is. */
function feePayerWording(fee?: VaultFeeAttribution): {
  feePayerNoun: string;
  feeRemedy: string;
  feeFault: VaultSimulationVerdict["fault"];
  /**
   * A fee-payer failure under sponsorship is always the sponsor's own
   * balance: simulation charges the fee to the sponsor and nothing else.
   */
  feeCause: { sponsorCause: "balance" } | Record<string, never>;
} {
  switch (fee?.kind) {
    case "sponsored":
      return {
        feePayerNoun: "SDP's fee sponsor",
        feeRemedy: "This is a problem on SDP's side, not with the wallet.",
        feeFault: "sponsor",
        feeCause: { sponsorCause: "balance" },
      };
    case "caller-provided":
      return {
        feePayerNoun: `the provided fee payer (${fee.feePayer})`,
        feeRemedy: "Fund the fee payer and retry.",
        feeFault: "caller",
        feeCause: {},
      };
    case "provider-executed":
    case "wallet-pays":
      return {
        feePayerNoun: "the wallet",
        feeRemedy: "Send SOL to the wallet and retry.",
        feeFault: "caller",
        feeCause: {},
      };
    case undefined:
      return {
        feePayerNoun: "the fee payer",
        feeRemedy: "It needs SOL before this can be retried.",
        feeFault: "caller",
        feeCause: {},
      };
    default:
      return assertNever(fee);
  }
}

export function describeVaultSimulationError(
  cause: unknown,
  fee?: VaultFeeAttribution,
  logs: readonly string[] = []
): VaultSimulationVerdict {
  const raw = stringifyRaw(cause);
  const parsed = simulationError.safeParse(cause);
  if (!parsed.success) return { message: raw, fault: "caller", raw };
  return { ...describeVerdictBody(parsed.data, raw, fee, logs), raw };
}

function describeVerdictBody(
  err: z.infer<typeof simulationError>,
  raw: string,
  fee: VaultFeeAttribution | undefined,
  logs: readonly string[]
): VaultSimulationVerdictBody {
  const { feePayerNoun, feeRemedy, feeFault, feeCause } = feePayerWording(fee);

  if (typeof err === "string") {
    switch (err) {
      case "AccountNotFound":
        return {
          refusal: solRefusal(fee),
          message: `${feePayerNoun} holds no SOL, so it cannot pay the network fee. ${feeRemedy}`,
          fault: feeFault,
          ...feeCause,
        };
      case "InsufficientFundsForFee":
        return {
          refusal: solRefusal(fee),
          message: `${feePayerNoun} does not hold enough SOL to pay the network fee. ${feeRemedy}`,
          fault: feeFault,
          ...feeCause,
        };
      // solana-core 4.5 (devnet as of 2026-12-01) reports an UNFUNDED fee payer
      // with this variant instead of AccountNotFound, while older runtimes use
      // it for a payer that is not a plain system account. The sentence names
      // no cause so it holds on both; the remedy still fixes the common one.
      case "InvalidAccountForFee":
        return {
          refusal: solRefusal(fee),
          message: `${feePayerNoun} cannot pay the network fee. ${feeFault === "sponsor" ? feeRemedy : "Check that the fee payer is a signing wallet and has enough SOL for fees. Then try again."}`,
          fault: feeFault,
          ...feeCause,
        };
      case "ProgramAccountNotFound":
        return {
          message: `a program this transaction calls does not exist on this cluster`,
          fault: "caller",
        };
      case BLOCKHASH_NOT_FOUND_VARIANT:
        return {
          message: `the network no longer recognizes this transaction's blockhash. Retry the request`,
          fault: "caller",
        };
      case "AlreadyProcessed":
        return {
          message: `an identical transaction was already processed. Retry the request to build a fresh one`,
          fault: "caller",
        };
      default:
        return {
          message: `the transaction failed with "${humanizeVariantName(err)}"`,
          fault: "caller",
        };
    }
  }

  const instruction = err.InstructionError;
  if (instruction !== undefined) {
    if (!instruction.success) return { message: "an instruction was rejected", fault: "caller" };
    const refined = describeInstructionFailureFromLogs(logs, fee);
    if (refined) return refined;
    return describeInstructionFailure(instruction.data, logs);
  }

  if (err.InsufficientFundsForRent !== undefined) {
    const accountIndex = err.InsufficientFundsForRent.account_index;
    // Account zero is the fee payer. Any other index can belong to a program.
    if (accountIndex === 0)
      return {
        message: `${feePayerNoun} needs more SOL for rent. ${feeRemedy}`,
        fault: feeFault,
        refusal: solRefusal(fee),
        ...feeCause,
      };
    return {
      message: `the account at index ${accountIndex} would be left below the rent-exempt minimum; the transaction needs more SOL for rent`,
      fault: "caller",
    };
  }

  return { message: raw, fault: "caller" };
}

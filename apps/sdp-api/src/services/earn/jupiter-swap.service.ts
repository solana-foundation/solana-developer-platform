import { providerNotConfigured, providerUnavailable, SdpEarnError } from "@sdp/earn/errors";
import type {
  EarnVaultInstruction,
  EarnVaultTransactionPlan,
  VaultProviderErrorCodeOf,
} from "@sdp/earn/types";
import {
  acceptTokenAmount,
  formatDecimalAmount,
  MAX_TOKEN_BASE_UNITS,
  TokenAmountError,
} from "@sdp/solana/amount";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import {
  JUPITER_AGGREGATOR_PROGRAM_ID,
  JUPITER_SWAP_SPONSORED_DEXES,
} from "@sdp/types/jupiter-swap-programs";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/addresses";
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { z } from "zod";
import { badRequest } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import type { VaultDeadline } from "./vault-deadline";

/**
 * Jupiter-routed swap legs for swap-funded deposits and provider DEX exits.
 *
 * A customer may fund a vault deposit in a stablecoin the vault does not take
 * (pay USDC into a PYUSD-denominated strategy). The gap is closed by a spot
 * swap routed through Jupiter's Swap API, PREPENDED into the same transaction
 * as the vault deposit, so the two legs land atomically or not at all.
 *
 * The vault builder checks the size after lookup-table compression and
 * simulates the swap and deposit together with the resolved fee payer.
 *
 * ── Why the deposit is sized to the swap's WORST-CASE output ────────────────
 * Jupiter's Router builds ExactIn swaps: the input is fixed and the output is
 * anything at or above `otherAmountThreshold` (the quote minus the slippage
 * tolerance). The vault deposit amount is encoded statically in its own
 * instruction, so it must be an amount the swap is GUARANTEED to deliver —
 * that is the threshold, not the quote. Output above the threshold stays in
 * the owner's token account. Sizing to the quote would fail the whole
 * transaction when the swap fills below that quote. The response reports both
 * numbers so callers can display the difference.
 *
 * ── Credentials ─────────────────────────────────────────────────────────────
 * `JUPITER_SWAP_API_KEY` (Portal key, `x-api-key` header), with
 * `JUPITER_SWAP_API_URL` defaulting to the keyed production base. Fail-closed
 * like every provider credential: no key, no network call, a 503 that names
 * the configuration gap. NEVER log or echo the key.
 */

const DEFAULT_JUPITER_SWAP_API_URL = "https://api.jup.ag/swap/v2";

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Account headroom asked of Jupiter's router, below its 64 default: the swap
 * shares the transaction with the vault deposit instructions and a memo, which
 * Jupiter cannot know about when it sizes a route. The retry value trades
 * price for compactness when the first composition exceeds the packet limit.
 */
const COMPOSED_SWAP_MAX_ACCOUNTS = 40;
/** Leave room for vault instructions within the 1,232-byte v0 packet. */
export const COMPACT_SWAP_ROUTE = { maxAccounts: 24, maxBytes: 700 } as const;

/**
 * The instruction trust boundary: Jupiter's answer is response-controlled
 * executable content headed for a transaction the wallet owner will
 * AUTHORIZE WHOLESALE, so its instructions are admitted against a
 * closed outer contract rather than trusted wholesale:
 *
 * - the only admitted auxiliary operation is an exact idempotent ATA create
 *   for the owner and one of the two requested mints; this stablecoin-only
 *   flow requests no wrapping, tips, platform fees, cleanup, or other work;
 * - the swap instruction's program must be the aggregator itself, so a
 *   "swap" cannot be substituted with a bare token transfer to an attacker's
 *   account, and its fixed accounts plus encoded amount/slippage must match
 *   the requested owner, mints, token accounts, and zero-fee contract;
 * - Jupiter's V2 route plan and remaining-account tail stay opaque. `/build`
 *   exists to expose Metis routing internals for composition, so the pinned
 *   Jupiter aggregator program is the reviewed execution boundary. We bind
 *   its stable outer economic contract instead of reimplementing every DEX
 *   adapter's private account schema;
 * - the only accounts that may carry the signer flag are the taker and the
 *   explicitly requested payer. The payer is admitted only as the exact ATA
 *   rent funder returned by `/build`; the swap authority remains the taker.
 *
 * An exact owner ATA create for a third mint is a route incompatibility.
 * Other contract violations are upstream faults. Both stop composition.
 * Pinned ids, deliberately not
 * configuration: widening this set must be a reviewed code change, exactly
 * like the well-known mint catalogue. If Jupiter ships a new router program,
 * builds fail closed until the id is added here.
 */
// biome-ignore lint/security/noSecrets: SPL Associated Token Account program id, public.
const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
// biome-ignore lint/security/noSecrets: Jupiter v6 event authority, public on-chain address.
const JUPITER_EVENT_AUTHORITY = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";

const EARN_SWAP_ALLOWED_PROGRAM_IDS: ReadonlySet<string> = new Set([
  JUPITER_AGGREGATOR_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
]);

// Anchor instruction discriminators from Jupiter v6's published V2 IDL. The
// request explicitly selects instructionVersion=V2, and only ExactIn V2 route
// variants are admitted. Token-ledger, ExactOut, and legacy variants fail
// closed instead of being interpreted with the wrong account layout.
const ROUTE_V2_DISCRIMINATOR = "bb64facc31c4af14";
const SHARED_ACCOUNTS_ROUTE_V2_DISCRIMINATOR = "d19853937cfed8e9";
const ROUTE_V2_FIXED_BYTES = 8 + 8 + 8 + 2 + 2 + 2;
const SHARED_ACCOUNTS_ROUTE_V2_FIXED_BYTES = 8 + 1 + 8 + 8 + 2 + 2 + 2;
const ROUTE_PLAN_LENGTH_BYTES = 4;
const SLIPPAGE_BPS_DENOMINATOR = 10_000n;

function isTokenAtoms(value: unknown): value is string {
  return (
    typeof value === "string" && /^\d{1,20}$/.test(value) && BigInt(value) <= MAX_TOKEN_BASE_UNITS
  );
}

function parseSwapInputAtoms(value: string, decimals: number): bigint {
  try {
    return acceptTokenAmount(value, decimals, { positive: true }).baseUnits;
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    throw badRequest(
      `Enter a positive swap amount with at most ${decimals} decimal places that fits the input token's range.`,
      { reason: "invalid_swap_amount" }
    );
  }
}

/** Jupiter's ExactIn V2 program rounds the post-slippage floor up. */
function exactInMinimumOutAtoms(quotedOutAtoms: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw providerUnavailable("Jupiter returned an invalid ExactIn slippage tolerance");
  }
  const numerator = quotedOutAtoms * BigInt(10_000 - slippageBps);
  return (numerator + SLIPPAGE_BPS_DENOMINATOR - 1n) / SLIPPAGE_BPS_DENOMINATOR;
}

/**
 * ── Compute-unit sizing for the composed transaction ────────────────────────
 * Jupiter's /build answer carries no compute-unit LIMIT (its integration
 * contract says: simulate at the maximum, then rebuild with a buffered, capped
 * limit), and its `computeBudgetInstructions` carry a compute-unit PRICE — a
 * priority fee the vault pipeline deliberately does not pay, so those are
 * never included rather than validated. The limit is derived LOCALLY: the
 * composed plan is first simulated under an explicit maximum-limit
 * instruction, the simulation's `unitsConsumed` is buffered by
 * `COMPUTE_UNIT_HEADROOM` and capped at Solana's 1.4M ceiling, and the plan
 * that is signed or compiled carries that limit as its FIRST instruction.
 * Without this, a high-CU route that fits under the 1.4M cap would be
 * rejected by Solana's per-instruction default budget despite being valid.
 *
 * The instruction is constructed HERE, never taken from the wire, so it is
 * not part of the upstream trust boundary above.
 */
const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
/** 15% headroom over the simulated consumption, the buffer Jupiter suggests. */
const COMPUTE_UNIT_HEADROOM_PCT = 15;

/** SetComputeUnitLimit (discriminator 2, u32 LE units), built locally. */
export function computeUnitLimitInstruction(units: number): EarnVaultInstruction {
  const bounded = Math.min(Math.max(Math.ceil(units), 1), MAX_COMPUTE_UNIT_LIMIT);
  const data = Buffer.alloc(5);
  data.writeUInt8(2, 0);
  data.writeUInt32LE(bounded, 1);
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: data.toString("base64") };
}

/** Replace provider limits with the one budget for the complete composed transaction. */
export function withComputeUnitLimit(
  plan: EarnVaultTransactionPlan,
  units: number
): EarnVaultTransactionPlan {
  if (plan.providerTransaction !== undefined)
    throw badRequest("The compute budget of a provider-signed transaction cannot be changed.");
  const instructions = plan.instructions.filter((instruction) => {
    if (instruction.programAddress !== COMPUTE_BUDGET_PROGRAM_ID) return true;
    const data = Buffer.from(instruction.data, "base64");
    return data.length !== 5 || data[0] !== 2;
  });
  return { ...plan, instructions: [computeUnitLimitInstruction(units), ...instructions] };
}

/** Buffered, capped limit from a probe simulation; the maximum when unreported. */
export function bufferedComputeUnitLimit(unitsConsumed: bigint | undefined): number {
  if (unitsConsumed === undefined || unitsConsumed <= 0n) return MAX_COMPUTE_UNIT_LIMIT;
  const buffered = (unitsConsumed * BigInt(100 + COMPUTE_UNIT_HEADROOM_PCT)) / 100n + 1n;
  return Number(
    buffered > BigInt(MAX_COMPUTE_UNIT_LIMIT) ? BigInt(MAX_COMPUTE_UNIT_LIMIT) : buffered
  );
}

export interface JupiterSwapRequest {
  /** Mint the owner pays with. */
  inputMint: string;
  /** The vault's own deposit mint. */
  outputMint: string;
  /** Swap input in source-token units, decimal string. */
  sourceAmount: string;
  /** The wallet that authorizes the swap and receives its output. */
  owner: string;
  /** Optional transaction-fee and ATA-rent payer, either a partner or Kora. */
  payer?: string;
  /** Only SDP sponsorship restricts Jupiter's venue selection. */
  sponsored?: boolean;
  /** Swap slippage tolerance, basis points. */
  slippageBps: number;
  /** Route account ceiling; see COMPOSED_SWAP_MAX_ACCOUNTS. */
  maxAccounts?: number;
  /** Byte budget for Jupiter's standalone v0 transaction before composition. */
  maxBytes?: number;
}

/** The swap leg, normalized to the vault plan's own instruction vocabulary. */
export interface JupiterSwapLeg {
  /** Setup + swap + cleanup, in execution order. Compute-budget and tip
   * instructions are deliberately excluded: the vault pipeline neither prices
   * priority fees nor tips, and the composed transaction must simulate exactly
   * as it will be sent. */
  instructions: EarnVaultInstruction[];
  /** Lookup tables the composed plan must be compressed with. */
  lookupTableAddresses: string[];
  /** What the swap consumes, source-token units, decimal string. */
  sourceAmount: string;
  /** Quoted output at the live rate, deposit-token units, decimal string. */
  quotedAmount: string;
  /**
   * The GUARANTEED output floor (quote minus tolerance), deposit-token units.
   * This is the amount a composed vault deposit must be sized to.
   */
  minOutAmount: string;
  /** Quoted price impact as a decimal ratio string. */
  priceImpactPct: string;
  /** Venue labels along the route, for display and diagnostics. */
  routeLabels: string[];
  slippageBps: number;
}

const solanaAddress = z.string().refine(isAddress);
const jupiterAccount = z.object({
  pubkey: solanaAddress,
  isSigner: z.boolean(),
  isWritable: z.boolean(),
});
type ExpectedJupiterAccount = z.input<typeof jupiterAccount>;

const jupiterInstruction = z.object({
  programId: solanaAddress,
  accounts: z.array(jupiterAccount),
  data: z.string(),
});
type JupiterApiInstruction = z.infer<typeof jupiterInstruction>;

// Parse every account, including the opaque venue tail. Compute budget
// instructions are ignored because the vault builder sets its own limit.
const jupiterBuildResponse = z.object({
  inputMint: z.string(),
  outputMint: z.string(),
  inAmount: z.string(),
  outAmount: z.string(),
  otherAmountThreshold: z.string(),
  slippageBps: z.number(),
  priceImpactPct: z.union([z.string(), z.number()]).nullish(),
  routePlan: z
    .array(z.object({ swapInfo: z.object({ label: z.string().nullish() }).nullish() }))
    .nullish(),
  setupInstructions: z.array(jupiterInstruction).nullish(),
  swapInstruction: jupiterInstruction,
  cleanupInstruction: jupiterInstruction.nullish(),
  otherInstructions: z.array(jupiterInstruction).nullish(),
  tipInstruction: jupiterInstruction.nullish(),
  addressesByLookupTableAddress: z.record(solanaAddress, z.array(z.string())).nullish(),
});
type JupiterBuildResponse = z.infer<typeof jupiterBuildResponse>;

interface ExpectedSwapAccounts {
  sourceTokenAccount: string;
  destinationTokenAccount: string;
  sourceTokenProgram: string;
  destinationTokenProgram: string;
}

function resolveJupiterSwapConfig(env: Env): { url: string; apiKey: string } {
  const apiKey = env.JUPITER_SWAP_API_KEY?.trim();
  if (!apiKey) {
    throw providerNotConfigured(
      "Earn swaps are not configured: JUPITER_SWAP_API_KEY is not set for this deployment"
    );
  }
  return {
    url: (env.JUPITER_SWAP_API_URL?.trim() || DEFAULT_JUPITER_SWAP_API_URL).replace(/\/+$/, ""),
    apiKey,
  };
}

export interface EarnSwapMintMetadata {
  decimals: number;
  tokenProgram: keyof typeof SPL_TOKEN_PROGRAMS;
}

/**
 * Mints the Earn-owned Jupiter boundary may admit.
 *
 * Most are the globally well-known token catalogue. Provider-intermediate
 * assets stay local to this boundary so adding one cannot accidentally expose
 * it in payment/token pickers: Hastra's wYLDS is spendable only as the exact
 * output of PRIME's native redeem leg and the input to its USDC exit. Its mint,
 * scale and classic-token owner come from the same pinned deployment registry
 * as the Hastra catalogue and execution package.
 */
const HASTRA_MAINNET_DEPLOYMENT = HASTRA_DEPLOYMENTS["mainnet-beta"];

const EARN_SWAP_MINT_METADATA_BY_MINT: ReadonlyMap<string, EarnSwapMintMetadata> = new Map([
  ...[...WELL_KNOWN_TOKEN_BY_MINT].map(
    ([mint, token]) =>
      [mint, { decimals: token.decimals, tokenProgram: token.tokenProgram }] as const
  ),
  ...(HASTRA_MAINNET_DEPLOYMENT
    ? [
        [
          HASTRA_MAINNET_DEPLOYMENT.wYldsMint,
          {
            decimals: HASTRA_MAINNET_DEPLOYMENT.decimals,
            tokenProgram: "spl-token" as const,
          },
        ] as const,
      ]
    : []),
]);

/**
 * Exact token metadata for a mint this service is allowed to reason about.
 * An unknown mint is a refusal: scaling with guessed decimals or deriving its
 * ATA through a guessed token program can move the wrong amount or account.
 */
export function requireEarnSwapMintMetadata(mint: string, role: string): EarnSwapMintMetadata {
  const token = EARN_SWAP_MINT_METADATA_BY_MINT.get(mint);
  if (!token) {
    throw badRequest(`Earn swaps do not support this ${role}: unrecognized mint ${mint}`);
  }
  return token;
}

/**
 * Jupiter wire instruction → the vault plan's plain-data instruction, admitted
 * against the trust boundary above: allowlisted program, valid addresses, and
 * no signer other than the taker.
 */
function toEarnVaultInstruction(
  instruction: JupiterApiInstruction,
  allowedSigners: ReadonlySet<string>
): EarnVaultInstruction {
  if (!EARN_SWAP_ALLOWED_PROGRAM_IDS.has(instruction.programId)) {
    throw providerUnavailable(
      "Jupiter returned an instruction for a program outside the swap contract",
      { programId: instruction.programId }
    );
  }
  return {
    programAddress: instruction.programId,
    accounts: instruction.accounts.map((account) => {
      if (account.isSigner && !allowedSigners.has(account.pubkey)) {
        // The taker and an explicitly requested payer are the only authorities
        // this transaction may carry. A foreign signer slot would either brick
        // the transaction or widen what the owner's signature authorizes.
        throw providerUnavailable(
          "Jupiter returned an instruction that requires an unexpected signer",
          { signer: account.pubkey }
        );
      }
      // Numeric AccountRole wire format (see EarnVaultAccountRef): bit 0 is
      // writable, bit 1 is signer — 0 readonly, 1 writable, 2 readonly-signer,
      // 3 writable-signer.
      return {
        address: account.pubkey,
        role: (account.isSigner ? 2 : 0) + (account.isWritable ? 1 : 0),
      };
    }),
    data: instruction.data,
  };
}

function decodeInstructionData(data: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw providerUnavailable("Jupiter returned an instruction with malformed base64 data");
  }
  return Buffer.from(data, "base64");
}

function sameAccount(
  actual: JupiterApiInstruction["accounts"][number] | undefined,
  expected: ExpectedJupiterAccount
): boolean {
  return (
    actual !== undefined &&
    actual.pubkey === expected.pubkey &&
    actual.isSigner === expected.isSigner &&
    actual.isWritable === expected.isWritable
  );
}

function isExpectedAtaCreate(
  instruction: JupiterApiInstruction,
  owner: string,
  payer: string,
  mint: string,
  tokenAccount: string,
  tokenProgram: string
): boolean {
  const accounts = instruction.accounts;
  const data = decodeInstructionData(instruction.data);
  return (
    instruction.programId === ASSOCIATED_TOKEN_PROGRAM_ID &&
    data.length === 1 &&
    data[0] === 1 &&
    accounts.length === 6 &&
    sameAccount(accounts[0], { pubkey: payer, isSigner: true, isWritable: true }) &&
    sameAccount(accounts[1], { pubkey: tokenAccount, isSigner: false, isWritable: true }) &&
    sameAccount(accounts[2], { pubkey: owner, isSigner: false, isWritable: false }) &&
    sameAccount(accounts[3], { pubkey: mint, isSigner: false, isWritable: false }) &&
    sameAccount(accounts[4], {
      pubkey: SYSTEM_PROGRAM_ID,
      isSigner: false,
      isWritable: false,
    }) &&
    sameAccount(accounts[5], { pubkey: tokenProgram, isSigner: false, isWritable: false })
  );
}

/** A route that requires opening a third token account is ineligible for composition. */
export class JupiterIntermediateAtaRequiredError extends SdpEarnError {
  constructor() {
    super("BAD_REQUEST", "This swap route requires an intermediate token account", {
      reason: "swap_requires_intermediate_account",
    });
    this.name = "JupiterIntermediateAtaRequiredError";
  }
}

async function isIntermediateAtaCreate(
  instruction: JupiterApiInstruction,
  request: JupiterSwapRequest,
  payer: string
): Promise<boolean> {
  if (instruction.programId !== ASSOCIATED_TOKEN_PROGRAM_ID) return false;
  const mint = instruction.accounts[3]?.pubkey;
  if (mint === undefined || mint === request.inputMint || mint === request.outputMint) return false;
  const token = EARN_SWAP_MINT_METADATA_BY_MINT.get(mint);
  if (token === undefined) return false;
  const tokenProgram = SPL_TOKEN_PROGRAMS[token.tokenProgram];
  const [ata] = await findAssociatedTokenPda({
    owner: address(request.owner),
    mint: address(mint),
    tokenProgram: address(tokenProgram),
  });
  return isExpectedAtaCreate(instruction, request.owner, payer, mint, ata, tokenProgram);
}

function requireSwapAccount(
  accounts: JupiterApiInstruction["accounts"],
  index: number,
  expected: ExpectedJupiterAccount,
  role: string
): void {
  if (!sameAccount(accounts[index], expected)) {
    throw providerUnavailable(`Jupiter returned a swap with an unexpected ${role}`);
  }
}

function validateSwapInstruction(
  instruction: JupiterApiInstruction,
  request: JupiterSwapRequest,
  expected: ExpectedSwapAccounts,
  inputAtoms: bigint,
  quotedOutAtoms: bigint,
  reportedMinOutAtoms: bigint
): void {
  if (instruction.programId !== JUPITER_AGGREGATOR_PROGRAM_ID) {
    throw providerUnavailable(
      "Jupiter returned a swap instruction that does not run its aggregator program",
      { programId: instruction.programId }
    );
  }

  const data = decodeInstructionData(instruction.data);
  const discriminator = data.subarray(0, 8).toString("hex");
  const sharedAccounts = discriminator === SHARED_ACCOUNTS_ROUTE_V2_DISCRIMINATOR;
  const route = discriminator === ROUTE_V2_DISCRIMINATOR;
  if (!sharedAccounts && !route) {
    throw providerUnavailable(
      "Jupiter returned a swap instruction outside the ExactIn V2 contract"
    );
  }

  const minimumBytes =
    (sharedAccounts ? SHARED_ACCOUNTS_ROUTE_V2_FIXED_BYTES : ROUTE_V2_FIXED_BYTES) +
    ROUTE_PLAN_LENGTH_BYTES;
  if (data.length < minimumBytes) {
    throw providerUnavailable("Jupiter returned a truncated swap instruction");
  }

  // V2 puts the fixed economic contract before its variable route plan. A
  // shared route adds one byte of router-account identity after the Anchor
  // discriminator; the remaining fields use the same widths.
  const amountOffset = sharedAccounts ? 9 : 8;
  const encodedInputAtoms = data.readBigUInt64LE(amountOffset);
  const encodedQuotedOutAtoms = data.readBigUInt64LE(amountOffset + 8);
  const encodedSlippageBps = data.readUInt16LE(amountOffset + 16);
  if (
    encodedInputAtoms !== inputAtoms ||
    encodedQuotedOutAtoms !== quotedOutAtoms ||
    encodedSlippageBps !== request.slippageBps ||
    data.readUInt16LE(amountOffset + 18) !== 0 ||
    data.readUInt16LE(amountOffset + 20) !== 0
  ) {
    throw providerUnavailable(
      "Jupiter returned a swap instruction that does not match the requested amount, slippage, or zero-fee contract"
    );
  }
  if (reportedMinOutAtoms !== exactInMinimumOutAtoms(encodedQuotedOutAtoms, encodedSlippageBps)) {
    throw providerUnavailable(
      "Jupiter returned a swap output floor that does not match its encoded ExactIn contract"
    );
  }

  // `/build` deliberately exposes Metis' opaque route plan and venue account
  // tail for transaction composition. The pinned Jupiter program interprets
  // those internals and remains the execution trust boundary. Locally decoding
  // its private Swap enum or DEX-specific account schemas would be incomplete,
  // brittle, and would silently disable valid routes as Jupiter evolves. The
  // stable contract we can enforce is the program, instruction variant, fixed
  // owner/token accounts, exact input and quoted output, slippage, and zero fees.

  const accounts = instruction.accounts;
  if (route) {
    requireSwapAccount(
      accounts,
      0,
      { pubkey: request.owner, isSigner: true, isWritable: false },
      "owner authority"
    );
    requireSwapAccount(
      accounts,
      1,
      { pubkey: expected.sourceTokenAccount, isSigner: false, isWritable: true },
      "owner source token account"
    );
    requireSwapAccount(
      accounts,
      2,
      { pubkey: expected.destinationTokenAccount, isSigner: false, isWritable: true },
      "owner destination token account"
    );
    requireSwapAccount(
      accounts,
      3,
      { pubkey: request.inputMint, isSigner: false, isWritable: false },
      "source mint"
    );
    requireSwapAccount(
      accounts,
      4,
      { pubkey: request.outputMint, isSigner: false, isWritable: false },
      "destination mint"
    );
    requireSwapAccount(
      accounts,
      5,
      { pubkey: expected.sourceTokenProgram, isSigner: false, isWritable: false },
      "source token program"
    );
    requireSwapAccount(
      accounts,
      6,
      { pubkey: expected.destinationTokenProgram, isSigner: false, isWritable: false },
      "destination token program"
    );
    const explicitDestination = accounts[7];
    if (
      !sameAccount(explicitDestination, {
        pubkey: JUPITER_AGGREGATOR_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      }) &&
      !sameAccount(explicitDestination, {
        pubkey: expected.destinationTokenAccount,
        isSigner: false,
        isWritable: true,
      })
    ) {
      throw providerUnavailable("Jupiter returned a swap with an unrelated output destination");
    }
    requireSwapAccount(
      accounts,
      8,
      { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      "event authority"
    );
    requireSwapAccount(
      accounts,
      9,
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      "aggregator program account"
    );
  } else {
    requireSwapAccount(
      accounts,
      0,
      { pubkey: accounts[0]?.pubkey ?? "", isSigner: false, isWritable: false },
      "program authority"
    );
    requireSwapAccount(
      accounts,
      1,
      { pubkey: request.owner, isSigner: true, isWritable: false },
      "owner authority"
    );
    requireSwapAccount(
      accounts,
      2,
      { pubkey: expected.sourceTokenAccount, isSigner: false, isWritable: true },
      "owner source token account"
    );
    requireSwapAccount(
      accounts,
      3,
      { pubkey: accounts[3]?.pubkey ?? "", isSigner: false, isWritable: true },
      "program source token account"
    );
    requireSwapAccount(
      accounts,
      4,
      { pubkey: accounts[4]?.pubkey ?? "", isSigner: false, isWritable: true },
      "program destination token account"
    );
    requireSwapAccount(
      accounts,
      5,
      { pubkey: expected.destinationTokenAccount, isSigner: false, isWritable: true },
      "owner destination token account"
    );
    requireSwapAccount(
      accounts,
      6,
      { pubkey: request.inputMint, isSigner: false, isWritable: false },
      "source mint"
    );
    requireSwapAccount(
      accounts,
      7,
      { pubkey: request.outputMint, isSigner: false, isWritable: false },
      "destination mint"
    );
    requireSwapAccount(
      accounts,
      8,
      { pubkey: expected.sourceTokenProgram, isSigner: false, isWritable: false },
      "source token program"
    );
    requireSwapAccount(
      accounts,
      9,
      { pubkey: expected.destinationTokenProgram, isSigner: false, isWritable: false },
      "destination token program"
    );
    requireSwapAccount(
      accounts,
      10,
      { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      "event authority"
    );
    requireSwapAccount(
      accounts,
      11,
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      "aggregator program account"
    );
  }
}

async function swapLegInstructions(
  body: JupiterBuildResponse,
  request: JupiterSwapRequest,
  expected: ExpectedSwapAccounts,
  inputAtoms: bigint,
  quotedOutAtoms: bigint,
  minOutAtoms: bigint
): Promise<EarnVaultInstruction[]> {
  const setupInstructions = body.setupInstructions ?? [];
  const payer = request.payer ?? request.owner;
  const seenSetups = new Set<string>();
  for (const instruction of setupInstructions) {
    const source = isExpectedAtaCreate(
      instruction,
      request.owner,
      payer,
      request.inputMint,
      expected.sourceTokenAccount,
      expected.sourceTokenProgram
    );
    const destination = isExpectedAtaCreate(
      instruction,
      request.owner,
      payer,
      request.outputMint,
      expected.destinationTokenAccount,
      expected.destinationTokenProgram
    );
    const identity = source ? "source" : destination ? "destination" : null;
    if (identity === null && (await isIntermediateAtaCreate(instruction, request, payer))) {
      throw new JupiterIntermediateAtaRequiredError();
    }
    if (identity === null || seenSetups.has(identity)) {
      throw providerUnavailable(
        "Jupiter returned a setup instruction outside the requested owner ATA contract"
      );
    }
    seenSetups.add(identity);
  }
  if (
    body.cleanupInstruction != null ||
    (body.otherInstructions?.length ?? 0) > 0 ||
    body.tipInstruction != null
  ) {
    throw providerUnavailable(
      "Jupiter returned auxiliary instructions that this stablecoin swap did not request"
    );
  }
  // Signer privileges apply across the transaction. Even a read-only
  // reference in the route would grant the aggregator signer privileges.
  if (
    payer !== request.owner &&
    body.swapInstruction.accounts.some(({ pubkey }) => pubkey === payer)
  ) {
    throw providerUnavailable("Jupiter included the fee payer in the swap instruction");
  }
  validateSwapInstruction(
    body.swapInstruction,
    request,
    expected,
    inputAtoms,
    quotedOutAtoms,
    minOutAtoms
  );
  const setupSigners = new Set([request.owner, payer]);
  const ownerOnly = new Set([request.owner]);
  return [
    ...setupInstructions.map((instruction) => toEarnVaultInstruction(instruction, setupSigners)),
    toEarnVaultInstruction(body.swapInstruction, ownerOnly),
  ];
}

/**
 * Ask Jupiter's Router for an ExactIn swap as raw instructions.
 *
 * `GET {base}/build` — the instructions-only surface. The meta-aggregator
 * (`/order` + `/execute`) is deliberately not used: it returns an assembled
 * transaction Jupiter itself executes, and this leg must instead ride inside
 * a transaction SDP simulates, sizes and (on the custody path) signs.
 *
 * Throws:
 * - `PROVIDER_NOT_CONFIGURED` (503) when no API key is deployed;
 * - 400 `AppError` when Jupiter refuses the pair/amount (no route, devnet
 *   mints, dust) — the caller's request is the thing to change;
 * - `PROVIDER_UNAVAILABLE` (503) when Jupiter is unavailable or violates the contract.
 */
export async function fetchJupiterSwapLeg(
  env: Env,
  deadline: VaultDeadline,
  request: JupiterSwapRequest
): Promise<JupiterSwapLeg> {
  const { url, apiKey } = resolveJupiterSwapConfig(env);
  if (
    request.sponsored &&
    (request.payer === undefined || !isAddress(request.payer) || request.payer === request.owner)
  ) {
    throw providerUnavailable("A sponsored swap requires a fee payer distinct from the owner");
  }
  const sourceToken = requireEarnSwapMintMetadata(request.inputMint, "input token");
  const destinationToken = requireEarnSwapMintMetadata(request.outputMint, "output token");
  const sourceDecimals = sourceToken.decimals;
  const depositDecimals = destinationToken.decimals;

  const amountAtoms = parseSwapInputAtoms(request.sourceAmount, sourceDecimals);
  const sourceTokenProgram = SPL_TOKEN_PROGRAMS[sourceToken.tokenProgram];
  const destinationTokenProgram = SPL_TOKEN_PROGRAMS[destinationToken.tokenProgram];
  const [[sourceTokenAccount], [destinationTokenAccount]] = await Promise.all([
    findAssociatedTokenPda({
      owner: address(request.owner),
      mint: address(request.inputMint),
      tokenProgram: address(sourceTokenProgram),
    }),
    findAssociatedTokenPda({
      owner: address(request.owner),
      mint: address(request.outputMint),
      tokenProgram: address(destinationTokenProgram),
    }),
  ]);
  const expectedAccounts: ExpectedSwapAccounts = {
    sourceTokenAccount,
    destinationTokenAccount,
    sourceTokenProgram,
    destinationTokenProgram,
  };

  const query = new URLSearchParams({
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    amount: amountAtoms.toString(),
    taker: request.owner,
    slippageBps: String(request.slippageBps),
    maxAccounts: String(request.maxAccounts ?? COMPOSED_SWAP_MAX_ACCOUNTS),
    instructionVersion: "V2",
    // Stable-stable legs never touch native SOL; disabling the wrap avoids
    // gratuitous wSOL setup instructions in a transaction that is size-bound.
    wrapAndUnwrapSol: "false",
  });
  if (request.payer !== undefined) query.set("payer", request.payer);
  if (request.sponsored) query.set("dexes", JUPITER_SWAP_SPONSORED_DEXES);
  if (request.maxBytes !== undefined) query.set("maxBytes", String(request.maxBytes));

  const response = await deadline.run("Building the Jupiter swap leg", () =>
    fetch(`${url}/build?${query.toString()}`, {
      headers: { "x-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  );

  await requireJupiterBuildResponse(response);

  let body: JupiterBuildResponse;
  try {
    body = jupiterBuildResponse.parse(await response.json());
  } catch {
    throw providerUnavailable("Jupiter swap routing returned an unreadable response");
  }
  if (!isTokenAtoms(body.otherAmountThreshold) || !isTokenAtoms(body.outAmount)) {
    throw providerUnavailable("Jupiter swap routing returned malformed amounts");
  }
  if (
    body.inputMint !== request.inputMint ||
    body.outputMint !== request.outputMint ||
    body.inAmount !== amountAtoms.toString() ||
    body.slippageBps !== request.slippageBps
  ) {
    throw providerUnavailable("Jupiter returned a quote outside the requested swap contract");
  }
  const minOutAtoms = BigInt(body.otherAmountThreshold);
  const quotedOutAtoms = BigInt(body.outAmount);
  if (minOutAtoms <= 0n) {
    throw badRequest("The quoted swap output is zero after slippage; increase the amount");
  }
  if (quotedOutAtoms < minOutAtoms) {
    throw providerUnavailable("Jupiter returned a swap floor above its quoted output");
  }

  return {
    instructions: await swapLegInstructions(
      body,
      request,
      expectedAccounts,
      amountAtoms,
      quotedOutAtoms,
      minOutAtoms
    ),
    lookupTableAddresses: Object.keys(body.addressesByLookupTableAddress ?? {}),
    sourceAmount: request.sourceAmount,
    quotedAmount: formatDecimalAmount(BigInt(body.outAmount), depositDecimals),
    minOutAmount: formatDecimalAmount(minOutAtoms, depositDecimals),
    priceImpactPct: String(body.priceImpactPct ?? "0"),
    routeLabels: (body.routePlan ?? [])
      .map((step) => step.swapInfo?.label)
      .filter((label): label is string => label != null && label.length > 0),
    slippageBps: request.slippageBps,
  };
}

/**
 * A Jupiter quote failure in the shared vault vocabulary (`vault-refusals.ts`), so every caller
 * answers it alike: a pair or amount Jupiter won't route is a refusal, which a withdrawal passes
 * over to its next route, and an outage is unavailable, which stops it with a 503.
 */
class JupiterQuoteError extends Error {
  constructor(
    readonly code: VaultProviderErrorCodeOf<"SWAP_REFUSED" | "SWAP_UNAVAILABLE">,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "JupiterQuoteError";
  }
}

/**
 * Statuses that are Jupiter's outage, not its refusal: a rejected key, a wrong base URL, a
 * timeout, a rate limit. None of them may close a route.
 */
const JUPITER_OUTAGE_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 408, 429]);

/** Jupiter refused the request itself, as when no route exists for the pair or amount. */
function isJupiterRefusal(status: number): boolean {
  return status >= 400 && status < 500 && !JUPITER_OUTAGE_STATUSES.has(status);
}

export interface JupiterSwapQuoteRequest {
  /** Mint the swap consumes. */
  inputMint: string;
  /** Mint the swap yields. */
  outputMint: string;
  /** ExactIn amount in the INPUT token's units, decimal string. */
  sourceAmount: string;
}

export interface JupiterSwapQuoteResult {
  /** Output at the live rate, OUTPUT token units, decimal string. */
  outAmount: string;
  /** Quoted price impact as a decimal ratio string. */
  priceImpactPct: string;
}

/**
 * Price an ExactIn swap WITHOUT building instructions.
 *
 * `GET {base}/order` with `taker` omitted is the v2 quote surface (the old
 * standalone `/quote` is deprecated): the response carries the routed
 * `outAmount` and no transaction. Used by the Ondo and Hastra provider quote
 * capabilities, where a slippage floor is later derived from this figure; it
 * shares the credential and approved-mint metadata with the build above. Its
 * failures carry the vault vocabulary instead (`SWAP_REFUSED` for a swap Jupiter
 * won't route, `SWAP_UNAVAILABLE` for an outage), so a withdrawal can pass a
 * refused swap over; the build keeps its own errors.
 */
export async function fetchJupiterSwapQuote(
  env: Env,
  deadline: VaultDeadline,
  request: JupiterSwapQuoteRequest
): Promise<JupiterSwapQuoteResult> {
  const { url, apiKey } = resolveJupiterSwapConfig(env);
  const sourceDecimals = requireEarnSwapMintMetadata(request.inputMint, "input token").decimals;
  const outputDecimals = requireEarnSwapMintMetadata(request.outputMint, "output token").decimals;

  const amountAtoms = parseSwapInputAtoms(request.sourceAmount, sourceDecimals);

  const query = new URLSearchParams({
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    amount: amountAtoms.toString(),
    swapMode: "ExactIn",
    // The execution path uses /build, whose only router is Metis.
    excludeRouters: "jupiterz,dflow,okx",
  });

  let response: Response;
  try {
    response = await deadline.run("Quoting the Jupiter swap", () =>
      fetch(`${url}/order?${query.toString()}`, {
        headers: { "x-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    );
  } catch (cause) {
    // A timeout or a dropped connection is an outage, never a refusal of this swap.
    throw new JupiterQuoteError("SWAP_UNAVAILABLE", "Jupiter swap quoting is unavailable", {
      cause,
    });
  }

  if (!response.ok) {
    const detail = await readJupiterError(response);
    if (isJupiterRefusal(response.status)) {
      // Jupiter's own words go to the log; the caller reads one fixed sentence.
      getLogger().warn({ status: response.status, detail }, "jupiter swap: quote refused");
      throw new JupiterQuoteError("SWAP_REFUSED", "Jupiter can't route this swap right now.");
    }
    getLogger().error(
      { status: response.status, detail },
      "jupiter swap: quote request failed upstream"
    );
    throw new JupiterQuoteError(
      "SWAP_UNAVAILABLE",
      `Jupiter swap quoting is unavailable (upstream ${response.status})`
    );
  }

  let body: {
    inputMint?: string;
    outputMint?: string;
    inAmount?: string;
    outAmount?: string;
    priceImpactPct?: string | number;
    router?: string;
  };
  try {
    body = (await response.json()) as typeof body;
  } catch (cause) {
    throw new JupiterQuoteError(
      "SWAP_UNAVAILABLE",
      "Jupiter swap quoting returned an unreadable response",
      { cause }
    );
  }
  if (!body || !isTokenAtoms(body.outAmount) || BigInt(body.outAmount) === 0n) {
    throw new JupiterQuoteError(
      "SWAP_UNAVAILABLE",
      "Jupiter swap quoting returned malformed amounts"
    );
  }
  if (
    body.router !== "metis" ||
    body.inputMint !== request.inputMint ||
    body.outputMint !== request.outputMint ||
    body.inAmount !== amountAtoms.toString()
  ) {
    throw providerUnavailable("Jupiter returned a quote outside the requested swap contract");
  }

  return {
    outAmount: formatDecimalAmount(BigInt(body.outAmount), outputDecimals),
    priceImpactPct: String(body.priceImpactPct ?? "0"),
  };
}

async function requireJupiterBuildResponse(response: Response): Promise<void> {
  if (response.ok) return;
  if (response.status === 400 || response.status === 422) {
    const detail = await readJupiterError(response);
    throw badRequest(`Jupiter could not route this swap: ${detail}. Try a different amount.`, {
      reason: "swap_route_unavailable",
    });
  }
  getLogger().error(
    { status: response.status, action: "route" },
    "jupiter swap request failed upstream"
  );
  throw providerUnavailable("The swap service is temporarily unavailable. Try again shortly.", {
    status: response.status,
  });
}

async function readJupiterError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) return body.error.trim();
  } catch {
    // Fall through to the status line.
  }
  return `HTTP ${response.status}`;
}

/**
 * Prepend a swap leg to a provider-built vault plan.
 *
 * Instruction order is the contract: the swap's setup/swap/cleanup run first
 * so the deposit instruction finds its funds; the caller then appends the
 * request memo last, exactly as an unswapped plan does. Everything else on the
 * plan — asset identity, accepted amounts, `createsShareAccount` — is the
 * PROVIDER's testimony about the deposit leg and passes through untouched.
 * Lookup tables are the union, deduplicated, because both legs were sized
 * against their own tables and compiling without either set could overflow
 * the packet.
 */
export function prependSwapLegToVaultPlan(
  plan: EarnVaultTransactionPlan,
  leg: JupiterSwapLeg,
  options?: { includeFallbackTable: boolean }
): EarnVaultTransactionPlan {
  if (plan.providerTransaction !== undefined)
    throw badRequest("A provider-signed transaction cannot be composed with a swap.");
  const tables = new Set([...leg.lookupTableAddresses, ...plan.lookupTables]);
  // Large reserve lists can crowd out a second signer. Include the vault
  // table in the compact route's existing batch, once.
  if (options?.includeFallbackTable && plan.lookupTableIfOversized) {
    tables.add(plan.lookupTableIfOversized);
  }
  return {
    ...plan,
    instructions: [...leg.instructions, ...plan.instructions],
    lookupTables: [...tables],
  };
}

/**
 * Append a payout swap leg to a provider-built vault exit.
 *
 * The mirror of `prependSwapLegToVaultPlan`: the exit runs first and pays the deposit
 * token into the owner's account, then the swap spends a fixed input from it. The swap is
 * ExactIn and sized to the exit's minimum, so an exit that pays less fails the whole
 * transaction rather than leaving a partial swap. The caller appends the request memo
 * last. Everything else on the plan is the provider's testimony about the exit.
 */
export function appendSwapLegToVaultPlan(
  plan: EarnVaultTransactionPlan,
  leg: JupiterSwapLeg,
  options?: { includeFallbackTable: boolean }
): EarnVaultTransactionPlan {
  if (plan.providerTransaction !== undefined)
    throw badRequest("A provider-signed transaction cannot be composed with a swap.");
  const tables = new Set([...plan.lookupTables, ...leg.lookupTableAddresses]);
  if (options?.includeFallbackTable && plan.lookupTableIfOversized) {
    tables.add(plan.lookupTableIfOversized);
  }
  return {
    ...plan,
    instructions: [...plan.instructions, ...leg.instructions],
    lookupTables: [...tables],
  };
}

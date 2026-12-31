import { createHash } from "node:crypto";
import type {
  EarnVaultAssetIdentity,
  EarnVaultDepositSource,
  EarnVaultTransactionPlan,
} from "@sdp/earn/types";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getRecentBlockhash, sendTransaction } from "@sdp/rpc/solana";
import { withTransientRpcRetry } from "@sdp/rpc/transient";
import {
  type BlockhashLifetime,
  buildTransactionMessage,
  type ComputeBudgetLimits,
  computeBudgetFromSimulation,
  countMessageAccounts,
  MAX_COMPUTE_BUDGET,
  MAX_V1_TRANSACTION_ACCOUNTS,
  type SdpTransactionVersion,
} from "@sdp/solana/transaction-message";
import { assertNever } from "@sdp/types/payments";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  type Address,
  type AddressesByLookupTableAddress,
  address,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  fetchAddressesForLookupTables,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageSize,
  getTransactionMessageSizeLimit,
  getTransactionSize,
  getTransactionSizeLimit,
  type Instruction,
  isAddress,
  isSolanaError,
  blockhash as parseBlockhash,
  pipe,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES,
  type Transaction,
} from "@solana/kit";
import { partiallySignTransactionMessageWithSigners } from "@solana/signers";
import { z } from "zod";
import { invalidField } from "@/lib/field-errors";
import { rethrowRpcReadFailure } from "@/lib/rpc-unavailable";
import { assertSponsoredSwapPrograms } from "./sponsored-swap";
import { type VaultDeadline, VaultDeadlineExceededError } from "./vault-deadline";
import { depositFundingFailure } from "./vault-deposit-funding";
import {
  describeVaultSimulationError,
  type VaultSimulationVerdict,
} from "./vault-simulation-error";
import { type VaultFeeMode, vaultRentPayer } from "./vault-sponsorship";

/**
 * Validate, simulate and compile provider-neutral strategy plans. Signing is
 * owned by the operation worker; broadcasting takes already-recorded bytes.
 */

/** A plain-data instruction from the provider contract, back in kit form. */
function toKitInstruction(instruction: EarnVaultTransactionPlan["instructions"][number]) {
  return {
    programAddress: address(instruction.programAddress),
    accounts: instruction.accounts.map((account) => ({
      address: address(account.address),
      role: account.role,
    })),
    data: Uint8Array.from(Buffer.from(instruction.data, "base64")),
  } as unknown as Instruction;
}

type VaultMemoKind =
  | "strategy-deposit"
  | "strategy-withdrawal"
  | "strategy-withdrawal-request"
  | "strategy-withdrawal-cancel";

/** The exact on-chain binding shared by the builder and history lookup. */
export function vaultRequestMemo(kind: VaultMemoKind, requestId: string, compact: boolean) {
  // For a queued request's id the full binding costs 151 packet bytes (memo
  // program key included) and the compact one 66. A second fee-payer signer
  // (a caller's partner wallet, or SDP's sponsor with its rent prefund) can
  // push a plan that fits with the owner paying past Solana's 1232-byte
  // limit: a sponsored first Veda queue request is 1290 bytes with the full
  // binding and 1205 with the compact one. Preserve the idempotency binding in
  // a short cryptographic form when a caller explicitly asks for the compact
  // retry: 132 bits remains far beyond the collision budget for transaction
  // intents.
  return compact
    ? `sdp:e:${
        {
          "strategy-deposit": "sd",
          "strategy-withdrawal": "sw",
          "strategy-withdrawal-request": "sr",
          "strategy-withdrawal-cancel": "sc",
        }[kind]
      }:${createHash("sha256").update(requestId).digest("base64url").slice(0, 22)}`
    : `sdp:earn:${kind}:${requestId}`;
}

/**
 * Bind the caller's idempotency key into the transaction plan.
 *
 * Deterministic Solana signing plus a shared recent blockhash would make
 * otherwise independent requests produce the same signature. The memo gives
 * each ledger intent a unique on-chain identity while retries of the same key
 * remain byte-for-byte equivalent. One helper for both directions so the
 * format cannot drift. The final signed transaction is measured after this
 * memo and any lookup-table compression are applied.
 */
export function appendVaultRequestMemo(
  plan: EarnVaultTransactionPlan,
  kind: VaultMemoKind,
  requestId: string,
  options: { compact?: boolean } = {}
): EarnVaultTransactionPlan {
  // A CCTP event signer makes every mint unique. Appending a memo would erase
  // its authorization. The ledger's signature constraint also refuses reused builds.
  if (plan.providerTransaction !== undefined) return plan;
  const payload = vaultRequestMemo(kind, requestId, options.compact === true);
  const memo = {
    programAddress: MEMO_PROGRAM_ADDRESS,
    accounts: [],
    data: Buffer.from(payload, "utf8").toString("base64"),
  };
  return {
    ...plan,
    instructions: [...plan.instructions, memo],
  };
}

export interface VaultExecutionScope {
  /** One absolute budget shared by every stage in this vault workflow. */
  deadline: VaultDeadline;
}

export interface VaultPlanExecutionScope extends VaultExecutionScope {
  /** Catalogue identity authorized by the route before provider plan creation. */
  expectedAssetIdentity: EarnVaultAssetIdentity;
}

/** RPC reads shared by the compute probe and final simulation of one route. */
export interface VaultSimulationReads extends BlockhashLifetime {
  lookupTables: AddressesByLookupTableAddress;
  /** The version the route was simulated at; a v1 route resolves no lookup tables. */
  version: SdpTransactionVersion;
}

export interface PreparedVaultPlanExecution extends VaultSimulationReads {
  plan: EarnVaultTransactionPlan;
  /** v1 only: the limits measured by the simulation, which the compiled message carries. */
  computeBudget?: ComputeBudgetLimits;
}

function assertExpectedPlan(
  plan: EarnVaultTransactionPlan,
  expectedAssetIdentity: EarnVaultAssetIdentity
): void {
  const { cluster } = currentClusterScope();
  if (plan.cluster !== cluster) {
    throw new Error(`Vault plan targets ${plan.cluster}, not the expected ${cluster} cluster`);
  }
  if (plan.assetIdentity.depositTokenMint !== expectedAssetIdentity.depositTokenMint) {
    throw new Error(
      `Vault plan deposit token mint ${plan.assetIdentity.depositTokenMint} does not match ` +
        `the expected ${expectedAssetIdentity.depositTokenMint}`
    );
  }
  if (plan.assetIdentity.shareMint !== expectedAssetIdentity.shareMint) {
    throw new Error(
      `Vault plan share mint ${plan.assetIdentity.shareMint} does not match ` +
        `the expected ${expectedAssetIdentity.shareMint}`
    );
  }
}

function immutableVaultTransaction(
  plan: EarnVaultTransactionPlan,
  owner: string,
  feePayer: string,
  additionalTransactionBytes = 0
) {
  const immutable = plan.providerTransaction;
  if (immutable === undefined) throw new Error("Provider transaction is required");
  const bytes = Uint8Array.from(Buffer.from(immutable.transactionBase64, "base64"));
  const transaction = getTransactionDecoder().decode(bytes);
  assertVaultTransactionFits(
    transaction,
    feePayer === owner ? false : "caller-provided",
    additionalTransactionBytes
  );
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (compiled.staticAccounts[0] !== feePayer)
    throw new Error("Provider transaction fee payer differs from the admitted payer");
  const expected = new Set([owner, feePayer, ...immutable.additionalSigners]);
  const actual = Object.keys(transaction.signatures);
  if (actual.length !== expected.size || actual.some((signer) => !expected.has(signer)))
    throw new Error("Provider transaction signer set differs from its admitted signer set");
  if (
    immutable.additionalSigners.length === 0 ||
    immutable.additionalSigners.some(
      (signer) =>
        signer === owner || signer === feePayer || transaction.signatures[address(signer)] == null
    )
  )
    throw new Error("Provider transaction lacks its required protocol signatures");
  return transaction;
}

/**
 * One RPC read a preparation needs, inside its deadline. Nothing is signed or sent yet, so a read
 * that fails or outlives the deadline is an outage to retry, never SDP's own failure.
 */
async function preparationRead<T>(
  deadline: VaultDeadline,
  label: string,
  read: () => Promise<T>
): Promise<T> {
  try {
    return await deadline.run(label, read);
  } catch (cause) {
    if (cause instanceof VaultDeadlineExceededError) {
      throw new RpcUnavailableError(
        "upstream_unavailable",
        cause.message,
        { cluster: currentClusterScope().cluster },
        { cause }
      );
    }
    return rethrowRpcReadFailure(cause);
  }
}

/**
 * Resolve a plan's declared lookup tables to their address lists.
 *
 * REQUIRED, not best-effort, and that asymmetry with the builder is deliberate:
 * the builder may build WITHOUT a table (it just splits earlier), but a plan
 * that declares one was SIZED with it, so compiling without it here could
 * exceed the packet limit — or worse, compile a different message than the one
 * simulated. A fetch failure is therefore a retryable error, never a silent
 * fallback.
 */
async function resolveLookupTables(
  deadline: VaultDeadline,
  tables: readonly string[],
  reads?: VaultLookupTableReads
): Promise<AddressesByLookupTableAddress> {
  if (tables.length === 0) return {};
  const missing = reads === undefined ? tables : tables.filter((table) => !reads.has(table));
  const rpc = createClusterRpc();
  const fetched =
    missing.length === 0
      ? {}
      : await preparationRead(deadline, "Fetching the vault lookup tables", () =>
          withTransientRpcRetry(() =>
            fetchAddressesForLookupTables(
              missing.map((table) => address(table)),
              rpc
            )
          )
        );
  if (reads === undefined) return fetched;
  for (const [table, addresses] of Object.entries(fetched)) reads.set(table, addresses);
  const resolved: AddressesByLookupTableAddress = {};
  for (const table of tables) {
    const addresses = reads.get(table);
    if (addresses !== undefined) resolved[address(table)] = addresses;
  }
  return resolved;
}

/**
 * Lookup tables one preparation has read, by table address, so each retry of the same build
 * reads only the tables it adds. Only successful reads are kept; a failed read is retried.
 */
export type VaultLookupTableReads = Map<string, Address[]>;

function applyLookupTables<TMessage>(
  message: TMessage,
  lookupTables: AddressesByLookupTableAddress
): TMessage {
  if (Object.keys(lookupTables).length === 0) return message;
  return compressTransactionMessageUsingAddressLookupTables(
    // biome-ignore lint/suspicious/noExplicitAny: kit narrows the message type through each pipe stage; compression preserves compilability.
    message as any,
    lookupTables
  ) as TMessage;
}

/**
 * Typed oversize refusal lets atomic swap-funded deposits retry a more
 * compact route without matching error text. A plan that still cannot fit
 * is refused before signing; it is never split into separate transactions.
 *
 * Vault exits deliberately fail closed on Kit's size limit for the message version
 * after lookup-table compression. If a real provider plan exceeds it,
 * supporting it requires a deliberate multi-transaction design with ordered
 * persistence, submission and reconciliation. Do not silently split the plan
 * or revive child records here.
 */
export class VaultTransactionTooLargeError extends Error {
  constructor(
    public readonly bytes: number,
    limit: number,
    extraSigner: "sponsored" | "caller-provided" | false
  ) {
    super(
      `Vault transaction is ${bytes} bytes; Solana allows at most ` +
        `${limit}` +
        (extraSigner === "sponsored"
          ? ". Sponsorship adds 96 bytes (one signature slot plus one account key) " +
            "that the provider did not know about when it sized this plan."
          : extraSigner === "caller-provided"
            ? ". The caller-provided fee payer adds 96 bytes (one signature slot plus one " +
              "account key) that the provider did not know about when it sized this plan."
            : "")
    );
    this.name = "VaultTransactionTooLargeError";
  }
}

function providerTransactionAllowance(fee: VaultFeeMode): number {
  return fee.kind === "provider-executed" ? fee.additionalTransactionBytes : 0;
}

/**
 * Refuse an oversized transaction, and on the sponsored path refuse it BEFORE
 * the paymaster is contacted.
 *
 * Safe to check on partially-signed bytes because the compiled message header
 * fixes `numRequiredSignatures`, so kit writes that many 64-byte slots whether
 * they are filled or not: the owner-signed encoding and the fully-signed
 * encoding of one message are byte-identical. Checking after the round trip
 * would spend a budget reservation (`signAsFeePayer` admits before it signs, and
 * nothing after that releases it) on a plan that can never be sent.
 */
function assertVaultTransactionFits(
  transaction: Transaction,
  extraSigner: "sponsored" | "caller-provided" | false,
  additionalTransactionBytes = 0
): void {
  const bytes = getTransactionSize(transaction) + additionalTransactionBytes;
  const limit = getTransactionSizeLimit(transaction);
  if (bytes <= limit) return;
  throw new VaultTransactionTooLargeError(bytes, limit, extraSigner);
}

/**
 * A stand-in lifetime for sizing a plan before its blockhash is read. Every
 * blockhash encodes as 32 bytes and `lastValidBlockHeight` never reaches the
 * wire, so a message compiled with it is exactly as long as the real one.
 */
const SIZING_LIFETIME = {
  blockhash: parseBlockhash("11111111111111111111111111111111"),
  lastValidBlockHeight: 0n,
};

/**
 * The one message every vault plan compiles to, so the sized, simulated and
 * handed-out messages cannot drift apart. v1 carries no lookup tables.
 */
function vaultTransactionMessage(
  plan: EarnVaultTransactionPlan,
  feePayer: Address,
  lifetime: BlockhashLifetime,
  lookupTables: AddressesByLookupTableAddress,
  version: SdpTransactionVersion,
  computeBudget?: ComputeBudgetLimits
) {
  const instructions = planInstructions(plan).map(toKitInstruction);
  return pipe(
    buildTransactionMessage({ feePayer, lifetime, instructions, version, computeBudget }),
    (m) => (version === 1 ? m : applyLookupTables(m, lookupTables))
  );
}

function vaultPlanFits(
  plan: EarnVaultTransactionPlan,
  feePayer: Address,
  tables: AddressesByLookupTableAddress,
  additionalTransactionBytes: number
): boolean {
  const message = vaultTransactionMessage(plan, feePayer, SIZING_LIFETIME, tables, 0);
  return (
    getTransactionMessageSize(message) + additionalTransactionBytes <=
    getTransactionMessageSizeLimit(message)
  );
}

const parsedLookupTable = z.object({
  program: z.literal("address-lookup-table"),
  parsed: z.object({
    type: z.literal("lookupTable"),
    info: z.object({
      addresses: z.array(z.custom<Address>((key) => typeof key === "string" && isAddress(key))),
    }),
  }),
});

/** Availability can use partial RPC results. Simulation requires every table. */
async function readSizingLookupTables(keys: ReadonlySet<string>, deadline: VaultDeadline) {
  const tables = [...keys].filter(isAddress);
  const readable = new Map<string, Address[]>();
  if (tables.length === 0) return readable;
  const response = await deadline
    .run("Fetching the vault lookup tables", () => {
      const rpc = createClusterRpc();
      return withTransientRpcRetry(() =>
        rpc.getMultipleAccounts(tables, { encoding: "jsonParsed" }).send()
      );
    })
    .catch(() => undefined);
  // A failed batch leaves every table-dependent route unread and retryable.
  if (!response) return readable;
  for (const [index, table] of tables.entries()) {
    const data = parsedLookupTable.safeParse(response.value[index]?.data);
    if (data.success) readable.set(table, data.data.parsed.info.addresses);
  }
  return readable;
}

/**
 * Size the candidate transactions without signing or simulating. Read shared
 * tables once, but compress each route with only the tables it would use. A
 * route too large for v0 still fits where every signer takes v1 (`allowedVersion`)
 * and it fits one v1 transaction, as preparation decides (`vaultTransactionVersion`).
 */
export async function sizeVaultPlans(
  plans: ReadonlyMap<string, EarnVaultTransactionPlan>,
  feePayer: Address,
  additionalTransactionBytes: number,
  deadline: VaultDeadline,
  allowedVersion: SdpTransactionVersion = 0
): Promise<Map<string, boolean>> {
  const fitsV1 = (plan: EarnVaultTransactionPlan) =>
    allowedVersion === 1 && vaultPlanFitsV1(plan, feePayer);
  const tables = new Set([...plans.values()].flatMap((plan) => plan.lookupTables));
  const all = await readSizingLookupTables(tables, deadline);
  const fits = new Map<string, boolean>();
  route: for (const [mint, plan] of plans) {
    const own: Record<string, Address[]> = {};
    for (const key of plan.lookupTables) {
      const addresses = all.get(key);
      // Preparation reads a plan's tables before it can move to v1, so an unread table leaves
      // the route unanswered at either version.
      if (addresses === undefined) continue route;
      own[key] = addresses;
    }
    try {
      fits.set(
        mint,
        vaultPlanFits(plan, feePayer, own, additionalTransactionBytes) || fitsV1(plan)
      );
    } catch (error) {
      if (!isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES)) throw error;
      fits.set(mint, fitsV1(plan));
    }
  }
  return fits;
}

/**
 * Whether the plan fits one v1 transaction: at most 64 accounts and 4,096 bytes, without lookup
 * tables. Local sizing only; no RPC.
 */
function vaultPlanFitsV1(plan: EarnVaultTransactionPlan, feePayer: Address): boolean {
  const message = vaultTransactionMessage(plan, feePayer, SIZING_LIFETIME, {}, 1);
  if (countMessageAccounts(message) > MAX_V1_TRANSACTION_ACCOUNTS) return false;
  const transaction = compileTransaction(message);
  return getTransactionSize(transaction) <= getTransactionSizeLimit(transaction);
}

/** {@link vaultPlanFits}, false where Kit refuses the v0 message for its account count. */
function vaultPlanFitsV0(
  plan: EarnVaultTransactionPlan,
  feePayer: Address,
  additionalTransactionBytes: number
): boolean {
  try {
    return vaultPlanFits(plan, feePayer, {}, additionalTransactionBytes);
  } catch (error) {
    if (isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES)) return false;
    throw error;
  }
}

/**
 * v0 unless the plan can't fit it. v1 only when every signer takes it (`allowed`), the plan does
 * not fit v0, and it fits v1. A plan with lookup tables can't be sized at v0 before its tables are
 * read, so it starts at v0 and {@link simulateVaultPlan} moves it to v1 once the compressed v0
 * still overflows. Local sizing only; no RPC.
 */
function vaultTransactionVersion(
  plan: EarnVaultTransactionPlan,
  feePayer: Address,
  allowed: SdpTransactionVersion,
  additionalTransactionBytes: number
): SdpTransactionVersion {
  if (allowed === 0 || plan.lookupTables.length > 0) return 0;
  if (vaultPlanFitsV0(plan, feePayer, additionalTransactionBytes)) return 0;
  return vaultPlanFitsV1(plan, feePayer) ? 1 : 0;
}

/**
 * Resolve the same payer for sizing and simulation after adding the swap and memo.
 * An omitted payer and one equal to the owner both arrive as wallet-pays.
 * Kit rejects an invoked payer before simulation can return a verdict.
 */
function validatedVaultFeePayer(
  plan: EarnVaultTransactionPlan,
  owner: Address,
  fee: VaultFeeMode
): Address {
  const payer = vaultRentPayer(fee) ?? owner;
  switch (fee.kind) {
    case "provider-executed":
      return payer;
    case "wallet-pays":
    case "sponsored":
    case "caller-provided":
      break;
    default:
      return assertNever(fee);
  }
  // A sponsored external wallet still signs as owner.
  if (plan.instructions.some((instruction) => instruction.programAddress === owner)) {
    throw invalidField(
      "source.ownerAddress",
      "invalid_signing_address",
      "source.ownerAddress cannot be a program this transaction invokes. Use the owner's signing wallet."
    );
  }
  if (
    fee.kind === "caller-provided" &&
    payer !== owner &&
    plan.instructions.some((instruction) => instruction.programAddress === payer)
  ) {
    throw invalidField(
      "feePayer",
      "invalid_signing_address",
      "feePayer cannot be a program this transaction invokes. Use a wallet that can sign or omit feePayer."
    );
  }
  return payer;
}

/**
 * Size the actual payer and signer set. Try the compact binding locally
 * before reading a fallback table or rebuilding the same deposit. Simulation
 * and signing still enforce the packet limit on the compressed transaction.
 */
export function bindDirectDeposit(
  plan: EarnVaultTransactionPlan,
  requestId: string,
  owner: Address,
  fee: VaultFeeMode,
  allowedVersion: SdpTransactionVersion = 0
): { plan: EarnVaultTransactionPlan; compact: boolean } {
  const full = appendVaultRequestMemo(plan, "strategy-deposit", requestId);
  const feePayer = validatedVaultFeePayer(full, owner, fee);
  const table = plan.lookupTableIfOversized;
  const allowance = providerTransactionAllowance(fee);
  if (
    table === undefined ||
    plan.providerTransaction !== undefined ||
    plan.lookupTables.length > 0 ||
    vaultTransactionVersion(full, feePayer, allowedVersion, allowance) === 1 ||
    vaultPlanFits(full, feePayer, {}, allowance)
  ) {
    return { plan: full, compact: false };
  }
  const compact = appendVaultRequestMemo(plan, "strategy-deposit", requestId, { compact: true });
  return {
    plan: vaultPlanFits(compact, feePayer, {}, allowance)
      ? compact
      : { ...compact, lookupTables: [table] },
    compact: true,
  };
}

export interface CompileUnsignedVaultTransactionInput extends VaultPlanExecutionScope {
  plan: EarnVaultTransactionPlan;
  /**
   * The wallet: required signer of the compiled message, and its fee
   * payer unless `feePayer` names someone else. A plain address on purpose —
   * SDP holds no signer for it, which is the whole point of the caller-signed
   * flow (PRO-1722).
   */
  owner: Address;
  /**
   * Optional caller-provided fee payer (the partner's wallet). When present
   * the compiled message requires ITS signature in slot zero alongside the
   * owner's, and whoever holds its key co-signs outside SDP before submit.
   */
  feePayer?: Address;
  /**
   * The successful simulation's preparation, REQUIRED rather than optional:
   * the caller-signed flow always simulates before handing bytes out, and
   * compiling from the same preparation is what guarantees the message the
   * owner signs is byte-for-byte the message that was simulated (same
   * blockhash, same resolved lookup tables).
   */
  prepared: PreparedVaultPlanExecution;
}

export interface UnsignedVaultTransaction {
  /** Reuse the simulated addresses to review the final wire message without another RPC. */
  lookupTables: AddressesByLookupTableAddress;
  /**
   * Wire bytes awaiting owner and any fee-payer signatures. Required provider
   * signatures are already verified and preserved on their exact message.
   */
  bytes: Uint8Array;
  /** Inclusive block height after which these exact bytes cannot land. */
  lastValidBlockHeight: string;
}

/**
 * Compile one complete strategy transaction for its operation signing step.
 * The worker proves the returned signed message matches these exact bytes.
 * A caller-provided `feePayer`
 * changes only who sits in the fee-payer seat (adding its signature slot); the
 * pipeline order is unchanged. Signature slots encode as
 * zeroed 64-byte runs, which means the unsigned encoding and the signed one
 * are the same length and the size check below is exact.
 */
export function compileUnsignedVaultTransaction(
  input: CompileUnsignedVaultTransactionInput
): UnsignedVaultTransaction {
  assertExpectedPlan(input.plan, input.expectedAssetIdentity);
  if (input.plan.providerTransaction !== undefined) {
    immutableVaultTransaction(
      input.plan,
      input.owner,
      input.feePayer === undefined ? input.owner : input.feePayer
    );
    const bytes = Uint8Array.from(
      Buffer.from(input.plan.providerTransaction.transactionBase64, "base64")
    );
    return {
      bytes,
      lookupTables: input.prepared.lookupTables,
      lastValidBlockHeight: input.plan.providerTransaction.lastValidBlockHeight,
    };
  }
  if (input.prepared.plan !== input.plan) {
    throw new Error("Vault execution preparation belongs to a different plan");
  }
  // A fee payer equal to the owner IS the owner paying: Solana deduplicates
  // account keys, so the compiled message would carry one signer slot and the
  // two-slot assertion below would refuse a legitimate build. Normalized here
  // so the invariant cannot depend on every caller pre-normalizing.
  const feePayer = input.feePayer === input.owner ? undefined : input.feePayer;
  const { lookupTables, blockhash, lastValidBlockHeight, version, computeBudget } = input.prepared;
  const transaction = compileTransaction(
    vaultTransactionMessage(
      input.plan,
      feePayer ?? input.owner,
      { blockhash, lastValidBlockHeight },
      lookupTables,
      version,
      computeBudget
    )
  );
  // Ordered and exact, never a bare set: kit places the fee payer at static
  // slot zero, and this assertion is what refuses a provider plan that
  // smuggles an extra signer — with or without a caller-provided fee payer.
  const requiredSignerAddresses = Object.keys(transaction.signatures);
  const expectedSignerAddresses = feePayer === undefined ? [input.owner] : [feePayer, input.owner];
  if (
    requiredSignerAddresses.length !== expectedSignerAddresses.length ||
    expectedSignerAddresses.some((address, index) => requiredSignerAddresses[index] !== address)
  ) {
    throw new Error(
      feePayer === undefined
        ? "Transactions must require only the owner signature"
        : "Transactions must require exactly the fee-payer and owner signatures"
    );
  }
  assertVaultTransactionFits(transaction, feePayer === undefined ? false : "caller-provided");
  const bytes = new Uint8Array(getTransactionEncoder().encode(transaction));
  return { bytes, lookupTables, lastValidBlockHeight: String(lastValidBlockHeight) };
}

/**
 * Broadcast bytes whose signature the caller has already recorded.
 *
 * Throwing here does NOT mean the transaction failed — it may have landed and
 * the response been lost. The caller must treat a throw as UNKNOWN and leave
 * the ledger row reconcilable against its recorded signature, never mark it
 * failed.
 */
export async function broadcastVaultTransaction(
  input: VaultExecutionScope & { bytes: Uint8Array }
): Promise<void> {
  const rpc = createClusterRpc();
  await input.deadline.run("Broadcasting the vault transaction", () =>
    sendTransaction(rpc, input.bytes)
  );
}

/** Return the one complete transaction supported by vault execution. */
function planInstructions(plan: EarnVaultTransactionPlan) {
  if (plan.instructions.length === 0) {
    throw new Error("Vault plan carried no instructions");
  }
  return plan.instructions;
}

export type VaultSimulationFailure = Omit<VaultSimulationVerdict, "message" | "raw"> & {
  ok: false;
  error: string;
  /** Absent when the plan was refused before simulation. */
  raw?: string;
  logs: readonly string[];
};

function failedSimulation(
  { message, ...verdict }: VaultSimulationVerdict,
  logs: readonly string[]
): VaultSimulationFailure {
  return { ok: false, error: message, ...verdict, logs };
}

/**
 * Compile a vault simulation at `version`. A v0 plan its own tables still leave oversized, or past
 * Kit's account limit, moves to v1 when `mayMoveToV1` (every signer takes v1 and the plan fits
 * it), at no extra read: the tables are dropped and the blockhash kept.
 */
async function compileVaultSimulation(input: {
  plan: EarnVaultTransactionPlan;
  feePayer: Address;
  lifetime: BlockhashLifetime;
  tables: AddressesByLookupTableAddress;
  version: SdpTransactionVersion;
  mayMoveToV1: boolean;
  additionalTransactionBytes: number;
}) {
  const compile = (tables: AddressesByLookupTableAddress, version: SdpTransactionVersion) =>
    // `sigVerify: false` + `replaceRecentBlockhash` so an unsigned message can be simulated: we
    // want the PROGRAM's verdict, not a signature check. v1 is simulated at the maximum limits;
    // the compiled message carries what it measured.
    partiallySignTransactionMessageWithSigners(
      vaultTransactionMessage(
        input.plan,
        input.feePayer,
        input.lifetime,
        tables,
        version,
        version === 1 ? MAX_COMPUTE_BUDGET : undefined
      )
    );
  const moveToV1 = async () => ({
    transaction: await compile({}, 1),
    version: 1 as const,
    lookupTables: {},
  });
  let transaction: Awaited<ReturnType<typeof compile>>;
  try {
    transaction = await compile(input.tables, input.version);
  } catch (error) {
    if (
      input.mayMoveToV1 &&
      isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES)
    )
      return moveToV1();
    throw error;
  }
  if (
    input.mayMoveToV1 &&
    getTransactionSize(transaction) + input.additionalTransactionBytes >
      getTransactionSizeLimit(transaction)
  )
    return moveToV1();
  return { transaction, version: input.version, lookupTables: input.tables };
}

/**
 * Simulate before signing.
 *
 * Worth the extra round trip on this path specifically: the instructions were
 * assembled by a third-party SDK against live vault state, so a stale reserve
 * set or a changed vault config surfaces here as a readable program error
 * instead of a landed, failed transaction the customer still paid for.
 *
 */
export async function simulateVaultPlan(
  input: VaultPlanExecutionScope & {
    plan: EarnVaultTransactionPlan;
    owner: Address;
    /** Same route, with only the compute-unit limit changed since the probe. */
    swapProbe?: VaultSimulationReads;
    /**
     * The highest version every signer takes (custody provider, or what the
     * caller said its wallets sign). Defaults to 0; v1 is used only where the
     * plan fits it.
     */
    allowedVersion?: SdpTransactionVersion;
    /** Only a deposit can attribute a failed input transfer to the funding wallet. */
    fundingMint?: string;
    depositSource?: EarnVaultDepositSource;
    /** Provider CPI targets for the final sponsored funding swap. */
    sponsoredSwapPrograms?: readonly string[];
    /** Tables this preparation already read; shared across its retries. */
    tableReads?: VaultLookupTableReads;
    /**
     * The SAME fee mode signing will use. Simulation enforces that the fee
     * payer can cover the fee, so simulating as the owner while signing as a
     * sponsor asks the chain a question about a transaction SDP never sends: a
     * custody wallet holding zero SOL is rejected here, with `AccountNotFound`
     * and no logs, and never reaches the signing it would have passed.
     */
    fee: VaultFeeMode;
  }
): Promise<
  | {
      ok: true;
      prepared: PreparedVaultPlanExecution;
      /** Compute units the simulation consumed, when the RPC reports them. */
      unitsConsumed?: bigint;
    }
  | VaultSimulationFailure
> {
  assertExpectedPlan(input.plan, input.expectedAssetIdentity);
  const feePayer = validatedVaultFeePayer(input.plan, input.owner, input.fee);
  if (input.plan.providerTransaction !== undefined) {
    const transaction = immutableVaultTransaction(
      input.plan,
      input.owner,
      feePayer,
      providerTransactionAllowance(input.fee)
    );
    const result = await preparationRead(
      input.deadline,
      "Simulating the provider vault transaction",
      () =>
        createClusterRpc()
          .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
            encoding: "base64",
            commitment: "confirmed",
            sigVerify: false,
            replaceRecentBlockhash: false,
          })
          .send()
    );
    if (result.value.err) {
      const logs = result.value.logs ?? [];
      return failedSimulation(
        describeVaultSimulationError(result.value.err, input.fee, logs),
        logs
      );
    }
    const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    return {
      ok: true,
      prepared: {
        plan: input.plan,
        lookupTables: Object.fromEntries(
          Object.entries(input.plan.providerTransaction.resolvedLookupTables).map(
            ([key, entries]) => [address(key), entries.map((entry) => address(entry))]
          )
        ),
        // Unused: the provider's bytes are handed out as the provider built them.
        version: 0,
        blockhash: parseBlockhash(compiled.lifetimeToken),
        lastValidBlockHeight: BigInt(input.plan.providerTransaction.lastValidBlockHeight),
      },
    };
  }
  try {
    planInstructions(input.plan);
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : "invalid vault plan",
      fault: "caller",
      logs: [],
    };
  }

  const extraSigner =
    input.fee.kind === "sponsored"
      ? "sponsored"
      : input.fee.kind === "caller-provided"
        ? "caller-provided"
        : false;
  const additionalTransactionBytes = providerTransactionAllowance(input.fee);
  // Solana's RPC rejects an oversized base64 transaction before it can
  // simulate anything. Classify that locally with the same typed verdict the
  // signing/unsigned-compile paths use, so callers can retry a compact route
  // or binding instead of leaking the RPC's -32602 as an internal error. A
  // plan without lookup tables already has its final size, so it is measured
  // before any read: a compact retry then costs the same round trips as a
  // plan that fit the first time.
  // A v1 route never reads lookup tables, so it is final-sized here too.
  let version =
    input.swapProbe?.version ??
    vaultTransactionVersion(
      input.plan,
      feePayer,
      input.allowedVersion ?? 0,
      additionalTransactionBytes
    );
  if (version === 1 || input.plan.lookupTables.length === 0) {
    assertVaultTransactionFits(
      compileTransaction(
        vaultTransactionMessage(input.plan, feePayer, SIZING_LIFETIME, {}, version)
      ),
      extraSigner,
      additionalTransactionBytes
    );
  }

  const rpc = createClusterRpc();
  // Lookup-table transport failures are infrastructure failures, not a
  // program simulation verdict. Let them reject so callers preserve their
  // idempotency key and return a retryable 5xx instead of a caller-fault 400.
  const [readTables, { blockhash, lastValidBlockHeight }] = await Promise.all([
    input.swapProbe?.lookupTables ??
      (version === 1
        ? {}
        : resolveLookupTables(input.deadline, input.plan.lookupTables, input.tableReads)),
    input.swapProbe ??
      preparationRead(input.deadline, "Fetching the vault simulation blockhash", () =>
        getRecentBlockhash(rpc, "confirmed")
      ),
  ]);
  const compiled = await compileVaultSimulation({
    plan: input.plan,
    feePayer,
    lifetime: { blockhash, lastValidBlockHeight },
    tables: readTables,
    version,
    mayMoveToV1:
      version === 0 &&
      input.swapProbe === undefined &&
      (input.allowedVersion ?? 0) === 1 &&
      vaultPlanFitsV1(input.plan, feePayer),
    additionalTransactionBytes,
  });
  version = compiled.version;
  const lookupTables = compiled.lookupTables;
  // A plan with lookup tables is sized here, once its tables have compressed it.
  assertVaultTransactionFits(compiled.transaction, extraSigner, additionalTransactionBytes);
  const wire = getBase64EncodedWireTransaction(compiled.transaction);
  const result = await preparationRead(input.deadline, "Simulating the vault transaction", () =>
    rpc
      .simulateTransaction(wire, {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
        ...((input.fundingMint || input.sponsoredSwapPrograms) && { innerInstructions: true }),
      })
      .send()
  );

  const innerInstructions =
    "innerInstructions" in result.value ? result.value.innerInstructions : null;
  if (result.value.err) {
    // Logs sharpen the verdict: `Custom: 1` alone is unreadable, while the
    // failing program's own log line says "insufficient lamports" outright.
    const logs = result.value.logs ?? [];
    const verdict = describeVaultSimulationError(result.value.err, input.fee, logs);
    const funding = await depositFundingFailure({
      verdict,
      cause: result.value.err,
      logs,
      fundingMint: input.fundingMint,
      owner: input.owner,
      depositSource:
        input.fundingMint === input.expectedAssetIdentity.depositTokenMint
          ? input.depositSource
          : undefined,
      transaction: compiled.transaction,
      lookupTables,
      innerInstructions,
    });
    return failedSimulation({ ...verdict, ...funding }, logs);
  }
  if (input.sponsoredSwapPrograms) {
    assertSponsoredSwapPrograms({
      transaction: compiled.transaction,
      lookupTables,
      innerInstructions,
      providerPrograms: input.sponsoredSwapPrograms,
      depositTokenMint: input.expectedAssetIdentity.depositTokenMint,
    });
  }
  const unitsConsumed = result.value.unitsConsumed;
  const reads = { plan: input.plan, lookupTables, blockhash, lastValidBlockHeight, version };
  // v1 carries the limits this simulation measured; v0 carries none.
  const prepared: PreparedVaultPlanExecution =
    version === 1 ? { ...reads, computeBudget: computeBudgetFromSimulation(result.value) } : reads;
  return {
    ok: true,
    prepared,
    ...(unitsConsumed === undefined ? {} : { unitsConsumed: BigInt(unitsConsumed) }),
  };
}

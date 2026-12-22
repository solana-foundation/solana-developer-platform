/**
 * Transaction message construction shared by every SDP build path.
 *
 * Every message SDP assembles itself starts here, so its transaction version
 * is decided in one place. Messages an SDK builds for us (issuance's Mosaic
 * templates) do not pass through it. Size checks use Kit's version-aware
 * helpers at each caller.
 *
 * A message is v0 unless every party that signs it can sign v1 (SIMD-0385:
 * up to 4,096 bytes, no lookup tables, compute budget in the message config).
 * Callers pass {@link transactionVersionForSigners} of the message's signers;
 * a signer the custody waist did not declare counts as v0.
 */

import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionSizeLimit,
  type Instruction,
  isInstructionWithData,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageHeapSize,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  setTransactionMessagePriorityFeeLamports,
  type TransactionMessage,
  type TransactionSigner,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  ComputeBudgetInstruction,
  identifyComputeBudgetInstruction,
  parseRequestHeapFrameInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
  parseSetLoadedAccountsDataSizeLimitInstruction,
} from "@solana-program/compute-budget";

/** The transaction versions SDP builds. */
export type SdpTransactionVersion = 0 | 1;

/** A recent blockhash and the last block height at which it is valid. */
export type BlockhashLifetime = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];

interface TransactionMessageInput {
  lifetime: BlockhashLifetime;
  instructions: readonly Instruction[];
  /** Defaults to 0. Pass {@link transactionVersionForSigners} of the message's signers. */
  version?: SdpTransactionVersion;
  /**
   * v1 only: limits measured for this transaction, from
   * {@link buildMeasuredTransactionMessage} or a simulation the caller already ran. They take
   * precedence over Compute Budget instructions among `instructions`.
   */
  computeBudget?: ComputeBudgetLimits;
}

/** The two limits a v1 message must carry. */
export interface ComputeBudgetLimits {
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
}

/** Build a message whose fee payer signs elsewhere (custody, a sponsor or the caller). */
export function buildTransactionMessage(input: TransactionMessageInput & { feePayer: Address }) {
  return pipe(
    emptyMessage(input.version),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendInstructions(input.instructions, m, input.version, input.computeBudget)
  );
}

/** Build a message whose fee payer is a signer attached to the message. */
export function buildTransactionMessageWithFeePayerSigner(
  input: TransactionMessageInput & { feePayer: TransactionSigner }
) {
  return pipe(
    emptyMessage(input.version),
    (m) => setTransactionMessageFeePayerSigner(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendInstructions(input.instructions, m, input.version, input.computeBudget)
  );
}

/**
 * Kit 7 builds, signs and sizes v1 at runtime but leaves version 1 out of
 * `createTransactionMessage`'s types, so a v1 message is typed as v0 here.
 * Read the version from the message (`message.version`), never its type.
 */
function emptyMessage(version: SdpTransactionVersion = 0) {
  // SAFETY: Kit 7's runtime creates the version it is given, 1 included; only its types stop at
  // 0, so a v1 message is typed as v0. Kit 8 types version 1 and removes this assertion.
  return createTransactionMessage({ version: version as 0 });
}

/**
 * Set a v1 message's total priority fee. Kit 7 types the setter for version-1 messages only, and
 * a message from {@link emptyMessage} is typed as v0 whatever its version.
 */
function setV1PriorityFeeLamports<TMessage extends TransactionMessage>(
  lamports: bigint,
  message: TMessage
): TMessage {
  // SAFETY: only appendInstructions calls this, for a message emptyMessage created at version 1
  // with no lookup tables (v1 has none), which is the message type this setter accepts.
  const v1Message = message as V1TransactionMessage;
  const withFee = setTransactionMessagePriorityFeeLamports(lamports, v1Message);
  // SAFETY: the setter writes only `config.priorityFeeLamports` and returns `message` otherwise
  // unchanged, so it is still the caller's TMessage.
  return withFee as TMessage;
}

/** The v1 message Kit 7's priority-fee setter accepts. */
type V1TransactionMessage = Parameters<typeof setTransactionMessagePriorityFeeLamports>[1];

/**
 * v0 carries the instructions as given. v1 ignores Compute Budget
 * instructions and defaults its compute-unit and loaded-account limits to
 * zero, so their values move into the message config, with v0's runtime
 * defaults where the caller set none, and the priority fee becomes the same
 * total in lamports.
 */
function appendInstructions<TMessage extends TransactionMessage>(
  instructions: readonly Instruction[],
  message: TMessage,
  version: SdpTransactionVersion = 0,
  measured?: ComputeBudgetLimits
) {
  if (version === 0) return appendTransactionMessageInstructions(instructions, message);
  const requested = readComputeBudget(instructions);
  const budget = { ...requested, ...measured };
  const rest: Instruction[] = instructions.filter(
    (instruction) => instruction.programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS
  );
  // The limit the same message carries as v0: what its instructions set, or the runtime default.
  const v0ComputeUnitLimit =
    requested.computeUnitLimit ??
    Math.min(MAX_COMPUTE_UNIT_LIMIT, DEFAULT_INSTRUCTION_COMPUTE_UNIT_LIMIT * rest.length);
  const computeUnitLimit = budget.computeUnitLimit ?? v0ComputeUnitLimit;
  const limited = pipe(
    appendTransactionMessageInstructions(rest, message),
    (m) => setTransactionMessageComputeUnitLimit(computeUnitLimit, m),
    (m) =>
      setTransactionMessageLoadedAccountsDataSizeLimit(
        budget.loadedAccountsDataSizeLimit ?? MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES,
        m
      ),
    (m) => (budget.heapSize === undefined ? m : setTransactionMessageHeapSize(budget.heapSize, m))
  );
  // Priced at the v0 limit, never a simulated or measured one: the fee the caller set stays the
  // fee it pays, whatever limit simulation runs at.
  const price = budget.microLamportsPerComputeUnit;
  return price === undefined || price === 0n
    ? limited
    : setV1PriorityFeeLamports(priorityFeeLamports(price, v0ComputeUnitLimit), limited);
}

/** The runtime's per-instruction default when a v0 transaction sets no limit. */
const DEFAULT_INSTRUCTION_COMPUTE_UNIT_LIMIT = 200_000;
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
/** The runtime's default (and maximum) loaded-accounts data size for a v0 transaction. */
const MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES = 64 * 1024 * 1024;

interface ComputeBudget {
  computeUnitLimit?: number;
  microLamportsPerComputeUnit?: bigint;
  loadedAccountsDataSizeLimit?: number;
  heapSize?: number;
}

/** Read the limits and price a message's Compute Budget instructions set, with the program's own decoders. */
function readComputeBudget(instructions: readonly Instruction[]): ComputeBudget {
  const budget: ComputeBudget = {};
  for (const instruction of instructions) {
    if (instruction.programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS) continue;
    if (!isInstructionWithData(instruction)) throw unreadableComputeBudget();
    switch (identifyComputeBudgetInstruction(instruction)) {
      case ComputeBudgetInstruction.RequestHeapFrame:
        budget.heapSize = parseRequestHeapFrameInstruction(instruction).data.bytes;
        break;
      case ComputeBudgetInstruction.SetComputeUnitLimit:
        budget.computeUnitLimit = parseSetComputeUnitLimitInstruction(instruction).data.units;
        break;
      case ComputeBudgetInstruction.SetComputeUnitPrice:
        budget.microLamportsPerComputeUnit =
          parseSetComputeUnitPriceInstruction(instruction).data.microLamports;
        break;
      case ComputeBudgetInstruction.SetLoadedAccountsDataSizeLimit:
        budget.loadedAccountsDataSizeLimit =
          parseSetLoadedAccountsDataSizeLimitInstruction(instruction).data.accountDataSizeLimit;
        break;
      default:
        throw unreadableComputeBudget();
    }
  }
  return budget;
}

function unreadableComputeBudget(): Error {
  return new Error("A Compute Budget instruction SDP cannot read cannot move into v1 config");
}

/** v0 charges price × limit micro-lamports; v1 takes the same total, rounded up, in lamports. */
function priorityFeeLamports(microLamportsPerComputeUnit: bigint, computeUnitLimit: number) {
  return (microLamportsPerComputeUnit * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
}

/** The highest limits a transaction may request: what v1 is simulated at before measuring. */
/**
 * The most bytes any transaction SDP builds may take: Kit's size limit for a v1 transaction,
 * which allows more than v0. Read from Kit so stored-transaction caps follow it.
 */
export const MAX_TRANSACTION_SIZE_BYTES = getTransactionSizeLimit(
  compileTransaction(
    buildTransactionMessage({
      feePayer: address("11111111111111111111111111111111"),
      lifetime: {
        blockhash: blockhash("11111111111111111111111111111111"),
        lastValidBlockHeight: 0n,
      },
      instructions: [],
      version: 1,
    })
  )
);

export const MAX_COMPUTE_BUDGET: ComputeBudgetLimits = {
  computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES,
};

/** Headroom over a simulation for state that moves before the transaction lands. */
const COMPUTE_UNIT_MARGIN = 1.2;
const COMPUTE_UNIT_FLOOR = 1_000;
const LOADED_ACCOUNTS_DATA_MARGIN = 1.2;
const LOADED_ACCOUNTS_DATA_FLOOR_BYTES = 16 * 1024;

/**
 * Limits for a transaction from its simulation at {@link MAX_COMPUTE_BUDGET}: what it used, with
 * a 20% margin, capped at the maximum. A simulation that reports no compute units yields none.
 */
export function computeBudgetFromSimulation(simulation: {
  unitsConsumed?: bigint | number | null;
  loadedAccountsDataSize?: number | null;
}): ComputeBudgetLimits | undefined {
  if (simulation.unitsConsumed === undefined || simulation.unitsConsumed === null) return undefined;
  const units = Number(simulation.unitsConsumed);
  const loaded = simulation.loadedAccountsDataSize;
  return {
    computeUnitLimit: Math.min(
      MAX_COMPUTE_UNIT_LIMIT,
      Math.ceil(units * COMPUTE_UNIT_MARGIN) + COMPUTE_UNIT_FLOOR
    ),
    loadedAccountsDataSizeLimit:
      loaded === undefined || loaded === null
        ? MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES
        : Math.min(
            MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES,
            Math.ceil(loaded * LOADED_ACCOUNTS_DATA_MARGIN) + LOADED_ACCOUNTS_DATA_FLOOR_BYTES
          ),
  };
}

/** Any Solana RPC client that can simulate: the cluster's and an SDK's alike. */
interface SimulationRpc {
  simulateTransaction(
    transaction: ReturnType<typeof getBase64EncodedWireTransaction>,
    config: {
      encoding: "base64";
      sigVerify: false;
      replaceRecentBlockhash: true;
      commitment: "confirmed";
    }
  ): {
    send(): Promise<{
      value: {
        err: unknown;
        unitsConsumed?: bigint | number | null;
        loadedAccountsDataSize?: number | null;
      };
    }>;
  };
}

/**
 * Simulate a v1 message at the maximum limits and return the limits it needs. One
 * `simulateTransaction`. A simulation that fails yields none: the message keeps its defaults, and
 * the failure surfaces where it is sent, exactly as it would without measuring. An RPC that cannot
 * answer throws, as any other read of the build does.
 */
async function measureComputeBudget(
  rpc: SimulationRpc,
  message: Parameters<typeof compileTransaction>[0]
): Promise<ComputeBudgetLimits | undefined> {
  const { value } = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(compileTransaction(message)), {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    })
    .send();
  return value.err === null ? computeBudgetFromSimulation(value) : undefined;
}

/**
 * {@link buildMeasuredTransactionMessage}, with the simulation's verdict: `simulated` is true when
 * a v1 message's measuring simulation succeeded, so a caller need not simulate it again before
 * sending. v0 is built as given, with no RPC, and is never `simulated`.
 */
export async function measureTransactionMessage(
  rpc: SimulationRpc,
  input: TransactionMessageInput & { feePayer: Address }
) {
  if (input.version !== 1) return { message: buildTransactionMessage(input), simulated: false };
  const computeBudget = await measureComputeBudget(
    rpc,
    buildTransactionMessage({ ...input, computeBudget: MAX_COMPUTE_BUDGET })
  );
  return {
    message: buildTransactionMessage({ ...input, computeBudget }),
    simulated: computeBudget !== undefined,
  };
}

/**
 * {@link buildTransactionMessage}, with a v1 message's limits measured by simulation. v0 is
 * built as given, with no RPC.
 */
export async function buildMeasuredTransactionMessage(
  rpc: SimulationRpc,
  input: TransactionMessageInput & { feePayer: Address }
) {
  return (await measureTransactionMessage(rpc, input)).message;
}

/** {@link buildTransactionMessageWithFeePayerSigner}, measured as {@link buildMeasuredTransactionMessage} is. */
export async function buildMeasuredTransactionMessageWithFeePayerSigner(
  rpc: SimulationRpc,
  input: TransactionMessageInput & { feePayer: TransactionSigner }
) {
  if (input.version !== 1) return buildTransactionMessageWithFeePayerSigner(input);
  const computeBudget = await measureComputeBudget(
    rpc,
    buildTransactionMessageWithFeePayerSigner({ ...input, computeBudget: MAX_COMPUTE_BUDGET })
  );
  return buildTransactionMessageWithFeePayerSigner({ ...input, computeBudget });
}

/** The most accounts a v1 message may name: it has no lookup tables to load more. */
export const MAX_V1_TRANSACTION_ACCOUNTS = 64;

/**
 * How many distinct accounts a message names: its fee payer, and every instruction's program and
 * accounts. A v1 message over {@link MAX_V1_TRANSACTION_ACCOUNTS} does not compile.
 */
export function countMessageAccounts(message: {
  readonly feePayer: { readonly address: Address };
  readonly instructions: readonly Instruction[];
}): number {
  const addresses = new Set<Address>([message.feePayer.address]);
  for (const instruction of message.instructions) {
    addresses.add(instruction.programAddress);
    for (const account of instruction.accounts ?? []) addresses.add(account.address);
  }
  return addresses.size;
}

const signerVersions = new WeakMap<TransactionSigner, SdpTransactionVersion>();

/**
 * Record the highest version `signer` can sign. Whoever makes a signer declares it: the custody
 * signing waist from its provider's capability, the batch estimate for its stand-in source, and
 * issuance for SDP's sponsor. An undeclared signer counts as v0.
 */
export function declareSignerTransactionVersion<TSigner extends TransactionSigner>(
  signer: TSigner,
  version: SdpTransactionVersion
): TSigner {
  signerVersions.set(signer, version);
  return signer;
}

/**
 * Whether SDP builds v1 transactions for providers and its sponsor. Off until
 * every revision that can read a queued SDP transaction (the operation worker
 * and the rollback target) verifies v1 signatures and stores v1 sizes; until
 * then a v1 build could be queued for a worker that rejects it. Earn strategy
 * transactions don't read it: they build v0 and fall back to v1 only when v0
 * can't fit (`vaultTransactionVersion` in sdp-api).
 */
export const TRANSACTION_V1_RELEASED = false;

/** The version to build for a signer that takes `version`: v0 until v1 is released. */
export function releasedTransactionVersion(version: SdpTransactionVersion): SdpTransactionVersion {
  return TRANSACTION_V1_RELEASED ? version : 0;
}

/** The version SDP's sponsor (Kora) signs. */
export const SPONSOR_TRANSACTION_VERSION = releasedTransactionVersion(1);

/**
 * The version for a message that each of `signers` signs. An empty list means only SDP's sponsor
 * signs and yields {@link SPONSOR_TRANSACTION_VERSION}; a caller may also pass the sponsor's signer
 * in, declared at that version, as issuance does. A signer object counts at the version declared
 * for it ({@link declareSignerTransactionVersion}), and an undeclared one (a no-op stand-in, a
 * generated keypair) as v0. A wallet named by its address is the caller's: it counts at
 * `callerWalletVersion`, what the caller said its wallet signs (v0 unless it said).
 */
export function transactionVersionForSigners(
  signers: readonly (TransactionSigner | Address)[],
  options: { callerWalletVersion?: SdpTransactionVersion } = {}
): SdpTransactionVersion {
  const callerWalletVersion = options.callerWalletVersion ?? 0;
  if (signers.length === 0) return SPONSOR_TRANSACTION_VERSION;
  return signers.every((signer) =>
    typeof signer === "string" ? callerWalletVersion === 1 : signerVersions.get(signer) === 1
  )
    ? 1
    : 0;
}

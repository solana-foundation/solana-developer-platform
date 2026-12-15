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
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageHeapSize,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  setTransactionMessagePriorityFeeLamports,
  type TransactionSigner,
} from "@solana/kit";

/** The transaction versions SDP builds. */
export type SdpTransactionVersion = 0 | 1;

/** A recent blockhash and the last block height at which it is valid. */
export type BlockhashLifetime = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];

interface TransactionMessageInput<TInstructions extends readonly Instruction[]> {
  lifetime: BlockhashLifetime;
  instructions: TInstructions;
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
export function buildTransactionMessage<const TInstructions extends readonly Instruction[]>(
  input: TransactionMessageInput<TInstructions> & { feePayer: Address }
) {
  return pipe(
    emptyMessage(input.version),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendInstructions(input.instructions, m, input.version, input.computeBudget)
  );
}

/** Build a message whose fee payer is a signer attached to the message. */
export function buildTransactionMessageWithFeePayerSigner<
  const TInstructions extends readonly Instruction[],
>(input: TransactionMessageInput<TInstructions> & { feePayer: TransactionSigner }) {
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
 * Kit 8 removes the cast.
 */
function emptyMessage(version: SdpTransactionVersion = 0) {
  return createTransactionMessage({ version: version as 0 });
}

/**
 * v0 carries the instructions as given. v1 ignores Compute Budget
 * instructions and defaults its compute-unit and loaded-account limits to
 * zero, so their values move into the message config, with v0's runtime
 * defaults where the caller set none, and the priority fee becomes the same
 * total in lamports.
 */
function appendInstructions<
  TMessage extends Parameters<typeof appendTransactionMessageInstructions>[1],
  const TInstructions extends readonly Instruction[],
>(
  instructions: TInstructions,
  message: TMessage,
  version: SdpTransactionVersion = 0,
  measured?: ComputeBudgetLimits
) {
  if (version === 0) return appendTransactionMessageInstructions(instructions, message);
  const budget = { ...readComputeBudget(instructions), ...measured };
  const rest = instructions.filter(
    (instruction) => instruction.programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS
  ) as unknown as TInstructions;
  const computeUnitLimit =
    budget.computeUnitLimit ??
    Math.min(MAX_COMPUTE_UNIT_LIMIT, DEFAULT_INSTRUCTION_COMPUTE_UNIT_LIMIT * rest.length);
  // biome-ignore lint/suspicious/noExplicitAny: the v1 config setters want a version-1 message, which Kit 7 cannot type.
  let built: any = appendTransactionMessageInstructions(rest, message);
  built = setTransactionMessageComputeUnitLimit(computeUnitLimit, built);
  built = setTransactionMessageLoadedAccountsDataSizeLimit(
    budget.loadedAccountsDataSizeLimit ?? MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES,
    built
  );
  if (budget.heapSize !== undefined) built = setTransactionMessageHeapSize(budget.heapSize, built);
  if (budget.microLamportsPerComputeUnit !== undefined && budget.microLamportsPerComputeUnit > 0n) {
    built = setTransactionMessagePriorityFeeLamports(
      priorityFeeLamports(budget.microLamportsPerComputeUnit, computeUnitLimit),
      built
    );
  }
  return built as ReturnType<typeof appendTransactionMessageInstructions<TMessage, TInstructions>>;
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

const COMPUTE_BUDGET_PROGRAM_ADDRESS = address("ComputeBudget111111111111111111111111111111");

/** Compute Budget instruction tags, each followed by one little-endian integer. */
const REQUEST_HEAP_FRAME = 1;
const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;
const SET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4;

function readComputeBudget(instructions: readonly Instruction[]): ComputeBudget {
  const budget: ComputeBudget = {};
  for (const instruction of instructions) {
    if (instruction.programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS) continue;
    const data = instruction.data;
    const view =
      data === undefined ? undefined : new DataView(data.buffer, data.byteOffset, data.byteLength);
    switch (view?.byteLength && view.getUint8(0)) {
      case REQUEST_HEAP_FRAME:
        budget.heapSize = view?.getUint32(1, true);
        break;
      case SET_COMPUTE_UNIT_LIMIT:
        budget.computeUnitLimit = view?.getUint32(1, true);
        break;
      case SET_COMPUTE_UNIT_PRICE:
        budget.microLamportsPerComputeUnit = view?.getBigUint64(1, true);
        break;
      case SET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT:
        budget.loadedAccountsDataSizeLimit = view?.getUint32(1, true);
        break;
      default:
        throw new Error("A Compute Budget instruction SDP cannot read cannot move into v1 config");
    }
  }
  return budget;
}

/** v0 charges price × limit micro-lamports; v1 takes the same total, rounded up, in lamports. */
function priorityFeeLamports(microLamportsPerComputeUnit: bigint, computeUnitLimit: number) {
  return (microLamportsPerComputeUnit * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
}

/** The highest limits a transaction may request: what v1 is simulated at before measuring. */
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
 * `simulateTransaction`. Measuring only tightens limits, so any failure (a simulation error or
 * an RPC that cannot answer) yields none: the message keeps its defaults, and whatever is wrong
 * surfaces where it is sent, exactly as it would without measuring.
 */
async function measureComputeBudget(
  rpc: SimulationRpc,
  message: Parameters<typeof compileTransaction>[0]
): Promise<ComputeBudgetLimits | undefined> {
  try {
    const { value } = await rpc
      .simulateTransaction(getBase64EncodedWireTransaction(compileTransaction(message)), {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
      })
      .send();
    return value.err === null ? computeBudgetFromSimulation(value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * {@link buildTransactionMessage}, with a v1 message's limits measured by simulation. v0 is
 * built as given, with no RPC.
 */
export async function buildMeasuredTransactionMessage<
  const TInstructions extends readonly Instruction[],
>(rpc: SimulationRpc, input: TransactionMessageInput<TInstructions> & { feePayer: Address }) {
  if (input.version !== 1) return buildTransactionMessage(input);
  const computeBudget = await measureComputeBudget(
    rpc,
    buildTransactionMessage({ ...input, computeBudget: MAX_COMPUTE_BUDGET })
  );
  return buildTransactionMessage({ ...input, computeBudget });
}

/** {@link buildTransactionMessageWithFeePayerSigner}, measured as {@link buildMeasuredTransactionMessage} is. */
export async function buildMeasuredTransactionMessageWithFeePayerSigner<
  const TInstructions extends readonly Instruction[],
>(
  rpc: SimulationRpc,
  input: TransactionMessageInput<TInstructions> & { feePayer: TransactionSigner }
) {
  if (input.version !== 1) return buildTransactionMessageWithFeePayerSigner(input);
  const computeBudget = await measureComputeBudget(
    rpc,
    buildTransactionMessageWithFeePayerSigner({ ...input, computeBudget: MAX_COMPUTE_BUDGET })
  );
  return buildTransactionMessageWithFeePayerSigner({ ...input, computeBudget });
}

const signerVersions = new WeakMap<object, SdpTransactionVersion>();

/**
 * Record the highest version `signer` can sign. The custody signing waist
 * calls this from its provider's declared capability.
 */
export function declareSignerTransactionVersion<TSigner extends object>(
  signer: TSigner,
  version: SdpTransactionVersion
): TSigner {
  signerVersions.set(signer, version);
  return signer;
}

/**
 * The version for a message that each of `signers` signs, with SDP's sponsor
 * left out: it signs v1, so a message only the sponsor signs takes an empty
 * list. A signer object counts at the version the custody waist declared for
 * it, and an undeclared one (a no-op stand-in, a generated keypair) as v0. A
 * wallet named by its address is the caller's: it counts at
 * `callerWalletVersion`, what the caller said its wallet signs (v0 unless it
 * said).
 */
export function transactionVersionForSigners(
  signers: readonly (object | Address)[],
  options: { callerWalletVersion?: SdpTransactionVersion } = {}
): SdpTransactionVersion {
  const callerWalletVersion = options.callerWalletVersion ?? 0;
  return signers.every((signer) =>
    typeof signer === "string" ? callerWalletVersion === 1 : signerVersions.get(signer) === 1
  )
    ? 1
    : 0;
}

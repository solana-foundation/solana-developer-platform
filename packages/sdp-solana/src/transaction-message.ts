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
  createTransactionMessage,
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
}

/** Build a message whose fee payer signs elsewhere (custody, a sponsor or the caller). */
export function buildTransactionMessage<const TInstructions extends readonly Instruction[]>(
  input: TransactionMessageInput<TInstructions> & { feePayer: Address }
) {
  return pipe(
    emptyMessage(input.version),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendInstructions(input.instructions, m, input.version)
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
    (m) => appendInstructions(input.instructions, m, input.version)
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
>(instructions: TInstructions, message: TMessage, version: SdpTransactionVersion = 0) {
  if (version === 0) return appendTransactionMessageInstructions(instructions, message);
  const budget = readComputeBudget(instructions);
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

import { createClusterRpc } from "@sdp/rpc/factory";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { parseTokenAmount } from "@sdp/solana/amount";
import { assertNever } from "@sdp/types/payments";
import {
  type Address,
  decodeTransactionFromRpcResponse,
  getAccountMetasFromCompiledTransactionMessage,
  getInstructionsFromCompiledTransactionMessage,
  isSolanaError,
  type ReadonlyUint8Array,
  type Signature,
  type TokenBalance,
} from "@solana/kit";
import { ValidateTransferError } from "@solana/pay";
import {
  identifySystemInstruction,
  parseTransferSolInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from "@solana-program/system";
import {
  findAssociatedTokenPda,
  identifyTokenInstruction,
  parseTransferCheckedInstruction,
  parseTransferInstruction,
  TokenInstruction,
} from "@solana-program/token";
import {
  parseTransferCheckedWithFeeInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_WITH_FEE_DISCRIMINATOR,
  TRANSFER_CHECKED_WITH_FEE_TRANSFER_FEE_DISCRIMINATOR,
} from "@solana-program/token-2022";
import {
  type InboundAmountRead,
  readInboundAmountAt,
  readInboundAmountIn,
} from "@/routes/payments/transfers/observed-transfers";
import { transactionEvidenceFromRaw } from "./raw-transaction-evidence";

function readTransaction(signature: Signature) {
  return createClusterRpc()
    .getTransaction(signature, {
      commitment: "finalized",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
      encoding: "base64",
    })
    .send();
}

export type TransactionResponse = Awaited<ReturnType<typeof readTransaction>>;

export interface PaymentRequestTransferFields {
  recipient: Address;
  amount: bigint;
  decimals: number;
  tokenProgram: Address;
  reference: Address;
  splToken?: Address;
}

/**
 * Validates the referenced transfer and its exact recipient balance increase in one read. Accounts
 * resolve through the transaction's loaded lookup-table addresses, in the runtime's order, so a
 * version-0 payment naming its recipient through a lookup table settles like a static one.
 *
 * @param signature - The transaction that carries the payment request's reference.
 * @param fields - The request's recipient, exact base-unit amount, mint facts and reference.
 * @returns The finalized transaction response the transfer was validated against, with the index
 *   of the outer instruction that pays (the last one, so another movement in the same
 *   transaction is never taken for the payment) and the base units it left the recipient: the
 *   transfer's amount less any fee it names, and for a token no more than the recipient's
 *   balance rose. That can exceed the request's amount.
 * @throws ValidateTransferError when the transaction fails, or its last instruction is not the
 *   expected transfer, or the recipient received less than the amount.
 */
export async function validatePaymentRequestTransfer(
  signature: Signature,
  fields: PaymentRequestTransferFields
): Promise<
  NonNullable<TransactionResponse> & {
    instructionIndex: number;
    paidAmount: bigint | null;
    movement: PaymentMovement;
  }
> {
  const response = await readTransaction(signature);
  if (response === null) {
    throw new ValidateTransferError("Transaction not found");
  }
  if (response.meta === null) {
    throw new ValidateTransferError("Transaction meta missing");
  }
  if (response.meta.err !== null) {
    throw new ValidateTransferError("Transaction failed");
  }
  let compiledMessage: ReturnType<typeof decodeTransactionFromRpcResponse>["compiledMessage"];
  let loadedAddresses: ReturnType<typeof decodeTransactionFromRpcResponse>["loadedAddresses"];
  let candidate:
    | ReturnType<typeof getInstructionsFromCompiledTransactionMessage>[number]
    | undefined;
  let instructionIndex: number;
  try {
    ({ compiledMessage, loadedAddresses } = decodeTransactionFromRpcResponse(response));
    const instructions = getInstructionsFromCompiledTransactionMessage(
      compiledMessage,
      loadedAddresses
    );
    candidate = instructions.at(-1);
    instructionIndex = instructions.length - 1;
  } catch (error) {
    if (!isSolanaError(error)) throw error;
    throw new ValidateTransferError("Transaction decode failed");
  }
  if (candidate === undefined || candidate.accounts === undefined || candidate.data === undefined) {
    throw new ValidateTransferError("Missing transfer instruction");
  }
  const instruction = { ...candidate, accounts: candidate.accounts, data: candidate.data };
  const matched =
    fields.splToken === undefined
      ? matchSolTransfer(instruction, fields.recipient)
      : await matchTokenTransfer(instruction, { ...fields, splToken: fields.splToken });
  const { recipientAccount, requiredAccounts } = matched;
  if (
    instruction.accounts.length !== requiredAccounts + 1 ||
    instruction.accounts[requiredAccounts].address !== fields.reference
  ) {
    throw new ValidateTransferError("Wrong payment reference");
  }
  const accountIndex = getAccountMetasFromCompiledTransactionMessage(
    compiledMessage,
    loadedAddresses
  ).findIndex((account) => account.address === recipientAccount);
  if (accountIndex === -1) throw new ValidateTransferError("Missing recipient account");
  // The recipient's balance proves the payment arrived; the ledger records what the referenced
  // instruction itself moved, which another transfer in the transaction does not change.
  validateReceivedAmount(response.meta, accountIndex, fields);
  const { paidAmount, movement } = await readPaymentMovement(
    response,
    signature,
    instructionIndex,
    fields,
    matched
  );
  // The referenced instruction is the payment: a gain made up by another transfer into the
  // recipient does not pay for it.
  // An amount a withheld fee leaves unknown is not refused: the recipient's balance proved the
  // payment, and it is recorded without an amount rather than an estimate.
  if (paidAmount !== null && paidAmount < fields.amount) {
    throw new ValidateTransferError("Amount not transferred");
  }
  return Object.assign({}, response, { instructionIndex, paidAmount, movement });
}

/** The rest of the row the deposit sync records for the payment's movement. */
export type PaymentMovement = Extract<InboundAmountRead, { kind: "moved" }>["movement"];

/**
 * The payment's movement as the deposit sync reads it, and what it left the recipient. For a
 * Token-2022 `transferChecked` the mint can withhold a fee the instruction does not name, so the
 * amount is the sync's attribution: null when that fee cannot be known but the transaction proves
 * the transfer left at least the request's amount. A payment it does not prove is never settled
 * on another credit to the same account.
 *
 * @throws ValidateTransferError "Amount not proven" when an unknown fee leaves the amount
 * unproven, and "Movement not readable" when the parsed body or its block time is not served yet,
 * or it shows no movement in; the check retries both.
 */
async function readPaymentMovement(
  response: NonNullable<TransactionResponse>,
  signature: Signature,
  instructionIndex: number,
  fields: PaymentRequestTransferFields,
  matched: { feeUnstated: boolean; paidAmount: bigint }
): Promise<{ paidAmount: bigint | null; movement: PaymentMovement }> {
  // The finalized raw body already read, through the deposit sync's own builder; the parsed body
  // is read only when the raw one holds an instruction the normalizer does not decode, and only
  // a successful one at the raw body's slot is taken.
  const evidence = transactionEvidenceFromRaw(response);
  const read =
    evidence === null
      ? await readInboundAmountAt(signature, instructionIndex, fields.recipient, {
          slot: response.slot,
        })
      : await readInboundAmountIn(evidence, signature, instructionIndex, fields.recipient);
  switch (read.kind) {
    case "unread":
    case "none":
      throw new ValidateTransferError("Movement not readable");
    case "moved": {
      if (!matched.feeUnstated) return { paidAmount: matched.paidAmount, movement: read.movement };
      if (read.amount !== null) {
        return {
          paidAmount: parseTokenAmount(read.amount, fields.decimals),
          movement: read.movement,
        };
      }
      const atLeast = read.atLeast === null ? 0n : parseTokenAmount(read.atLeast, fields.decimals);
      if (atLeast < fields.amount) throw new ValidateTransferError("Amount not proven");
      return { paidAmount: null, movement: read.movement };
    }
    default:
      return assertNever(read);
  }
}

/**
 * Whether a token instruction is Token-2022's `TransferCheckedWithFee` (transfer fee extension 26,
 * instruction 1), which the legacy token client cannot identify.
 */
function isTransferCheckedWithFee(instruction: {
  programAddress: Address;
  data: ReadonlyUint8Array;
}): boolean {
  return (
    instruction.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
    instruction.data[0] === TRANSFER_CHECKED_WITH_FEE_DISCRIMINATOR &&
    instruction.data[1] === TRANSFER_CHECKED_WITH_FEE_TRANSFER_FEE_DISCRIMINATOR
  );
}

/**
 * Reads a candidate's last instruction with a program client. An instruction the client cannot
 * decode, such as a Token-2022-only one, is not the expected transfer, so it is refused like any
 * other wrong payment and the scan moves past it.
 *
 * @param read - The program client call.
 * @param refusal - The `ValidateTransferError` message when the client cannot decode it.
 * @returns What the client read.
 * @throws ValidateTransferError when the client throws a `SolanaError`.
 */
function decodeInstruction<T>(read: () => T, refusal: string): T {
  try {
    return read();
  } catch (error) {
    if (isSolanaError(error)) throw new ValidateTransferError(refusal);
    throw error;
  }
}

type CandidateInstruction = Parameters<typeof parseTransferCheckedInstruction>[0] & {
  programAddress: Address;
};

/** The transfer's recipient account and how many accounts it names before the reference. */
interface MatchedTransfer {
  recipientAccount: Address;
  requiredAccounts: number;
  /** Base units the instruction leaves the recipient: its amount less any fee it names. */
  paidAmount: bigint;
  /** A Token-2022 `transferChecked`: a fee the mint withholds is not in the instruction. */
  feeUnstated: boolean;
}

function matchSolTransfer(instruction: CandidateInstruction, recipient: Address): MatchedTransfer {
  if (
    instruction.programAddress !== SYSTEM_PROGRAM_ADDRESS ||
    decodeInstruction(() => identifySystemInstruction(instruction), "Invalid SOL transfer") !==
      SystemInstruction.TransferSol
  ) {
    throw new ValidateTransferError("Invalid SOL transfer");
  }
  const parsed = decodeInstruction(
    () => parseTransferSolInstruction(instruction),
    "Invalid SOL transfer"
  );
  if (parsed.accounts.destination.address !== recipient)
    throw new ValidateTransferError("Wrong recipient");
  return {
    recipientAccount: recipient,
    requiredAccounts: Object.keys(parsed.accounts).length,
    paidAmount: parsed.data.amount,
    feeUnstated: false,
  };
}

async function matchTokenTransfer(
  instruction: CandidateInstruction,
  fields: PaymentRequestTransferFields & { splToken: Address }
): Promise<MatchedTransfer> {
  if (instruction.programAddress !== fields.tokenProgram)
    throw new ValidateTransferError("Wrong token program");
  const [recipientAccount] = await findAssociatedTokenPda({
    owner: fields.recipient,
    mint: fields.splToken,
    tokenProgram: fields.tokenProgram,
  });
  const checked = (
    parsed:
      | ReturnType<typeof parseTransferCheckedInstruction>
      | ReturnType<typeof parseTransferCheckedWithFeeInstruction>
  ): MatchedTransfer => {
    if (
      parsed.accounts.destination.address !== recipientAccount ||
      parsed.accounts.mint.address !== fields.splToken ||
      parsed.data.decimals !== fields.decimals
    )
      throw new ValidateTransferError("Wrong token transfer");
    const statedFee = "fee" in parsed.data ? parsed.data.fee : null;
    return {
      recipientAccount,
      requiredAccounts: Object.keys(parsed.accounts).length,
      paidAmount: parsed.data.amount - (statedFee ?? 0n),
      feeUnstated: statedFee === null && fields.tokenProgram === TOKEN_2022_PROGRAM_ADDRESS,
    };
  };
  // A transfer-fee mint's payment: the fee comes out of the transfer, and the balance check still
  // requires the recipient to receive the full amount.
  if (isTransferCheckedWithFee(instruction)) {
    return checked(
      decodeInstruction(
        () => parseTransferCheckedWithFeeInstruction(instruction),
        "Invalid token transfer instruction"
      )
    );
  }
  switch (
    decodeInstruction(
      () => identifyTokenInstruction(instruction),
      "Invalid token transfer instruction"
    )
  ) {
    case TokenInstruction.TransferChecked:
      return checked(
        decodeInstruction(
          () => parseTransferCheckedInstruction(instruction),
          "Invalid token transfer instruction"
        )
      );
    case TokenInstruction.Transfer: {
      const parsed = decodeInstruction(
        () => parseTransferInstruction(instruction),
        "Invalid token transfer instruction"
      );
      if (parsed.accounts.destination.address !== recipientAccount)
        throw new ValidateTransferError("Wrong token recipient");
      return {
        recipientAccount,
        requiredAccounts: Object.keys(parsed.accounts).length,
        paidAmount: parsed.data.amount,
        feeUnstated: false,
      };
    }
    default:
      throw new ValidateTransferError("Invalid token transfer instruction");
  }
}

/** A new ATA contributes zero pre-balance, but only a matching post-balance proves receipt. */
function validateReceivedAmount(
  meta: {
    preBalances: readonly bigint[];
    postBalances: readonly bigint[];
    preTokenBalances?: readonly TokenBalance[];
    postTokenBalances?: readonly TokenBalance[];
  },
  accountIndex: number,
  fields: PaymentRequestTransferFields
): void {
  let received: bigint;
  if (fields.splToken === undefined) {
    const pre = meta.preBalances[accountIndex];
    const post = meta.postBalances[accountIndex];
    if (pre === undefined || post === undefined)
      throw new ValidateTransferError("Missing SOL balance data");
    received = post - pre;
  } else {
    const pre = meta.preTokenBalances?.find((balance) => balance.accountIndex === accountIndex);
    const post = meta.postTokenBalances?.find((balance) => balance.accountIndex === accountIndex);
    if (
      post === undefined ||
      post.mint !== fields.splToken ||
      post.uiTokenAmount.decimals !== fields.decimals ||
      (pre !== undefined &&
        (pre.mint !== fields.splToken || pre.uiTokenAmount.decimals !== fields.decimals))
    ) {
      throw new ValidateTransferError("Missing or mismatched token balance data");
    }
    // Newly created ATAs have no pre-token balance; the matching post entry is required.
    received =
      BigInt(post.uiTokenAmount.amount) -
      (pre === undefined ? 0n : BigInt(pre.uiTokenAmount.amount));
  }
  if (received < fields.amount) throw new ValidateTransferError("Amount not transferred");
}

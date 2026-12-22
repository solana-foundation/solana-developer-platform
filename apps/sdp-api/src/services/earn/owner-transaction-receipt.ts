import { parseKaminoDepositReceipt } from "@sdp/kamino/deposit-receipt";
import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { currentClusterScope } from "@sdp/rpc/scope";
import { type TransactionReceipt, tokenBalanceEvidence } from "@sdp/rpc/solana";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { earnProviderDepositSettlement } from "@sdp/types/provider-access";
import {
  address,
  blockhash,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  type SignaturesMap,
  signatureBytes,
  type TransactionMessageBytes,
} from "@solana/kit";
import type { EarnWalletTransactionRow } from "@/db/repositories/earn-wallet-transactions.repository";
import { shareBalanceBefore } from "./share-balance-before";
import { walletSignatureError } from "./vault-wallet.service";
import { withdrawalCredit } from "./withdrawal-credit";

/**
 * jsonParsed supplies signatures and the blockhash alongside parsed CPIs.
 * Rebuild the message from our own bytes and verify every signature over it.
 * This pins the account order, fee payer, lookup tables and every instruction
 * without a second wire-format fetch or live lookup-table reads.
 */
async function matchOwnerMessage(
  build: EarnWalletTransactionRow,
  receipt: TransactionReceipt["response"]
) {
  const prepared = getTransactionDecoder().decode(
    getBase64Encoder().encode(build.unsigned_transaction)
  );
  const signers = Object.keys(prepared.signatures);
  const { message, signatures } = receipt.transaction;
  if (signatures.length !== signers.length) return null;
  const compiled = getCompiledTransactionMessageDecoder().decode(prepared.messageBytes);
  // SAFETY: Kit's compiled-message encoder supplies these branded wire bytes.
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    ...compiled,
    lifetimeToken: blockhash(message.recentBlockhash),
  }) as TransactionMessageBytes;
  const slots: SignaturesMap = {};
  for (const [index, signer] of signers.entries()) {
    const key = message.accountKeys[index];
    if (!key?.signer || key.pubkey !== signer) return null;
    slots[address(signer)] = signatureBytes(getBase58Encoder().encode(signatures[index]));
  }
  const transaction = { messageBytes, signatures: slots };
  if (await walletSignatureError(build, transaction)) return null;
  return getBase64EncodedWireTransaction(transaction);
}

/** Retry incomplete evidence without repeatedly failing the entire scan. */
export class PendingOwnerReceipt extends Error {}

/** A finalized receipt never changes, so one that disproves the delivery is held. */
export class ContradictedOwnerReceipt extends Error {}

/**
 * An RPC can omit token metadata, and a retry can supply it. Present metadata
 * is final: an identity change or inconsistent balances contradicts delivery,
 * as in provider settlement. Any omission keeps the whole receipt pending.
 */
function finalizedDeltas(...legs: ReturnType<typeof tokenBalanceEvidence>[]) {
  const problems = legs.flatMap((leg) => ("reason" in leg ? [leg.reason] : []));
  for (const reason of problems) {
    switch (reason) {
      case "token_metadata_missing":
      case "token_owner_missing":
        throw new PendingOwnerReceipt(`Finalized Earn receipt omits token metadata (${reason})`);
      case "token_identity_changed":
      case "token_metadata_inconsistent":
        break;
      default:
        throw new Error(`Unhandled Earn receipt problem: ${reason satisfies never}`);
    }
  }
  if (problems.length)
    throw new ContradictedOwnerReceipt(
      `Finalized Earn receipt has inconsistent token balances (${problems[0]})`
    );
  return legs.map((leg) => ("delta" in leg ? leg.delta : null));
}

/**
 * Both legs must land in the prepared transaction, at the same owner. A payout swap adds a
 * third: the payout token it delivered, settled the same way the worker settles it.
 */
function verifyWithdrawalDelivery(
  build: EarnWalletTransactionRow,
  parsed: TransactionReceipt["parsed"]
) {
  const match = { owner: build.owner_address };
  const swapMint = build.payout_swap_mint ?? null;
  const swapInput = build.payout_swap_input ?? null;
  const legs = [
    tokenBalanceEvidence(parsed, { ...match, mint: build.share_mint }),
    tokenBalanceEvidence(parsed, { ...match, mint: build.token_mint }),
  ];
  if (swapMint !== null) legs.push(tokenBalanceEvidence(parsed, { ...match, mint: swapMint }));
  const [shares, payout, delivered] = finalizedDeltas(...legs);
  const credit = withdrawalCredit(
    payout ?? null,
    swapMint === null || swapInput === null
      ? null
      : { input: swapInput, delivered: delivered ?? null }
  );
  if (!shares || shares.baseUnits >= 0n || !credit)
    throw new ContradictedOwnerReceipt("Finalized Earn withdrawal has no share debit or payout");
  const debitedShares = formatDecimalAmount(-shares.baseUnits, shares.decimals);
  if (compareDecimalAmounts(debitedShares, build.amount_requested) !== 0)
    throw new ContradictedOwnerReceipt(
      "Earn withdrawal share debit differs from the prepared amount"
    );
  return credit;
}

function verifyDepositDelivery(
  build: EarnWalletTransactionRow,
  { response: receipt, parsed }: TransactionReceipt
) {
  const [shares] = finalizedDeltas(
    tokenBalanceEvidence(parsed, { owner: build.owner_address, mint: build.share_mint })
  );
  if (!shares || shares.baseUnits <= 0n)
    throw new ContradictedOwnerReceipt("Finalized Earn deposit has no share credit");
  const sharesOut = formatDecimalAmount(shares.baseUnits, shares.decimals);
  if (build.min_shares_out !== null && compareDecimalAmounts(sharesOut, build.min_shares_out) < 0)
    throw new ContradictedOwnerReceipt("Earn share credit is below the prepared floor");
  if (build.provider !== "kamino") return { sharesOut };
  // Like token metadata, an RPC can omit inner instructions.
  if (!receipt.meta?.innerInstructions)
    throw new PendingOwnerReceipt("Finalized Kamino deposit receipt omits inner instructions");
  const depositReceipt = parseKaminoDepositReceipt(receipt, currentClusterScope().cluster, {
    signature: parsed.signature,
    owner: build.owner_address,
    vault: build.vault_address,
    tokenMint: build.token_mint,
    shareMint: build.share_mint,
    requestedAmount: build.amount_requested,
  });
  if (!depositReceipt || depositReceipt.sharesOut !== sharesOut)
    throw new ContradictedOwnerReceipt("Kamino deposit receipt does not match the share credit");
  return { depositReceipt };
}

/** Only an atomic delivery to the prepared owner can settle a scanned build. */
export async function verifyOwnerTransactionReceipt(
  build: EarnWalletTransactionRow,
  receipt: TransactionReceipt
) {
  if (
    build.custody_wallet_id !== null ||
    build.fee_mode === "sponsored" ||
    (build.direction === "deposit" && earnProviderDepositSettlement(build.provider) !== "atomic") ||
    receipt.response.meta?.err !== null
  )
    return null;
  const signedTransactionBase64 = await matchOwnerMessage(build, receipt.response);
  if (!signedTransactionBase64) return null;
  const delivery =
    build.direction === "deposit"
      ? verifyDepositDelivery(build, receipt)
      : verifyWithdrawalDelivery(build, receipt.parsed);
  const sharesBefore = shareBalanceBefore(
    receipt.parsed,
    build.provider,
    build.owner_address,
    build.share_mint,
    build.direction,
    "sharesOut" in delivery && delivery.sharesOut ? delivery.sharesOut : build.amount_requested
  );
  return {
    signature: receipt.parsed.signature,
    signedTransactionBase64,
    lastValidBlockHeight: build.last_valid_block_height,
    finalizedExecution: {
      slot: receipt.parsed.slot.toString(),
      delivery: { ...delivery, sharesBefore },
    },
  };
}

/** A signature-verified movement observed outside SDP, never sent by a worker. */
export type VerifiedOwnerTransaction = NonNullable<
  Awaited<ReturnType<typeof verifyOwnerTransactionReceipt>>
>;

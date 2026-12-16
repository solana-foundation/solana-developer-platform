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
import { walletSignatureError } from "./vault-wallet.service";

/**
 * jsonParsed supplies signatures and the blockhash alongside parsed CPIs.
 * Rebuild the message from our own bytes and verify every signature over it.
 * This pins the account order, fee payer, lookup tables and every instruction
 * without a second wire-format fetch or live lookup-table reads.
 */
async function matchOwnerMessage(
  build: EarnWalletTransactionRow,
  receipt: TransactionReceipt["raw"]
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
export class PendingOwnerDepositReceipt extends Error {}

/** Only an atomic delivery to the prepared owner can settle a customer deposit. */
export async function verifyOwnerDepositReceipt(
  build: EarnWalletTransactionRow,
  { raw: receipt, parsed }: TransactionReceipt
) {
  if (
    build.direction !== "deposit" ||
    build.custody_wallet_id !== null ||
    build.fee_mode === "sponsored" ||
    earnProviderDepositSettlement(build.provider) !== "atomic" ||
    receipt.meta?.err !== null
  )
    return null;
  const signedTransactionBase64 = await matchOwnerMessage(build, receipt);
  if (!signedTransactionBase64) return null;
  const shares = tokenBalanceEvidence(parsed, {
    owner: build.owner_address,
    mint: build.share_mint,
  });
  if ("reason" in shares || !shares.delta || shares.delta.baseUnits <= 0n) {
    throw new PendingOwnerDepositReceipt("Missing finalized Earn deposit share credit");
  }
  const sharesOut = formatDecimalAmount(shares.delta.baseUnits, shares.delta.decimals);
  if (build.min_shares_out !== null && compareDecimalAmounts(sharesOut, build.min_shares_out) < 0)
    throw new Error("Earn share credit is below the prepared floor");
  const depositReceipt =
    build.provider === "kamino"
      ? parseKaminoDepositReceipt(receipt, currentClusterScope().cluster, {
          signature: parsed.signature,
          owner: build.owner_address,
          vault: build.vault_address,
          tokenMint: build.token_mint,
          shareMint: build.share_mint,
          requestedAmount: build.amount_requested,
        })
      : null;
  if (build.provider === "kamino" && depositReceipt?.sharesOut !== sharesOut)
    throw new PendingOwnerDepositReceipt("Missing or inconsistent Kamino deposit receipt");
  return {
    signature: parsed.signature,
    signedTransactionBase64,
    lastValidBlockHeight: build.last_valid_block_height,
    finalizedExecution: { delivery: depositReceipt ? { depositReceipt } : { sharesOut } },
  };
}

/** A signature-verified deposit observed outside SDP, never sent by a worker. */
export type VerifiedOwnerDeposit = NonNullable<
  Awaited<ReturnType<typeof verifyOwnerDepositReceipt>>
>;

import type { Address } from "@solana/kit";
import { type Failed, ProviderCallError, parseAnswer, type Signed } from "#/outcome";
import type { CustodyProviderDefinition } from "#/provider";
import {
  PRIVY_POLICY_VIOLATION_CODE,
  privyErrorAnswerSchema,
  privyRpcPath,
  privySignTransactionAnswerSchema,
  privySignTransactionBody,
  privyWalletAnswerSchema,
  privyWalletPath,
  signatureFromSignedTransaction,
} from "./api";

/** Privy server wallets. Direct Signing only: one request, a signature or a policy refusal. */
export const privyProvider = {
  id: "privy",
  walletIdPrefix: "privy_",
  async getWallet(send, walletId): Promise<{ address: Address }> {
    const answer = parseAnswer(
      privyWalletAnswerSchema,
      await send({ method: "GET", path: privyWalletPath(walletId) })
    );
    return { address: answer.address };
  },
  async sign(send, { wallet, transaction }): Promise<Signed | Failed> {
    const response = await send({
      method: "POST",
      path: privyRpcPath(wallet.walletId),
      body: privySignTransactionBody(transaction),
    });
    const refusal = privyErrorAnswerSchema.safeParse(response.body);
    if (
      response.status >= 400 &&
      refusal.success &&
      refusal.data.code === PRIVY_POLICY_VIOLATION_CODE
    ) {
      return { phase: "failed", reason: "policy", providerStatus: PRIVY_POLICY_VIOLATION_CODE };
    }
    const answer = parseAnswer(privySignTransactionAnswerSchema, response);
    const signature = signatureFromSignedTransaction(
      answer.data.signed_transaction,
      wallet.address
    );
    if (!signature) throw new ProviderCallError("unreadable_answer", response.status);
    return { phase: "signed", signature, providerStatus: "signed" };
  },
} as const satisfies CustodyProviderDefinition;

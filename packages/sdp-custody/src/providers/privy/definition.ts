import type { ProviderPolicyCheck } from "@sdp/types/custody";
import type { Address } from "@solana/kit";
import { type Failed, ProviderCallError, parseAnswer, type Signed } from "#/outcome";
import type { CredentialCheck, CustodyProviderDefinition, WalletRecord } from "#/provider";
import {
  isPrivyCredentialRefusal,
  PRIVY_WALLETS_PATH,
  privyCreateWalletBody,
  privyExternalWalletPath,
  privyRpcPath,
  privySignTransactionAnswerSchema,
  privySignTransactionBody,
  privyWalletAnswerSchema,
  privyWalletListAnswerSchema,
  privyWalletPath,
  privyWalletPolicyAnswerSchema,
  privyWalletRecordSchema,
  signatureFromSignedTransaction,
} from "./api";
import { privySignRefusal } from "./status";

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
    const refusal = privySignRefusal(response);
    if (refusal) return refusal;
    const answer = parseAnswer(privySignTransactionAnswerSchema, response);
    const signature = signatureFromSignedTransaction(
      answer.data.signed_transaction,
      wallet.address
    );
    if (!signature) throw new ProviderCallError("unreadable_answer", response.status);
    return { phase: "signed", signature, providerStatus: "signed" };
  },
  wallets: {
    async create(send, { externalId, idempotencyKey }): Promise<WalletRecord> {
      return parseAnswer(
        privyWalletRecordSchema,
        await send({
          method: "POST",
          path: PRIVY_WALLETS_PATH,
          body: privyCreateWalletBody(externalId),
          idempotencyKey,
        })
      );
    },
    async read(send, walletId): Promise<WalletRecord> {
      return parseAnswer(
        privyWalletRecordSchema,
        await send({ method: "GET", path: privyWalletPath(walletId) })
      );
    },
    async find(send, externalId): Promise<WalletRecord | null> {
      const response = await send({ method: "GET", path: privyExternalWalletPath(externalId) });
      if (response.status === 404) return null;
      return parseAnswer(privyWalletRecordSchema, response);
    },
  },
  credential: {
    async check(send): Promise<CredentialCheck> {
      // Privy can return 500 for an empty app with limit=1; use its default first page.
      const response = await send({ method: "GET", path: PRIVY_WALLETS_PATH });
      if (response.status === 401) return "failed";
      if (response.status === 400) {
        return isPrivyCredentialRefusal(response) ? "failed" : "retry_unknown";
      }
      if (response.status !== 200) return "retry_unknown";
      return privyWalletListAnswerSchema.safeParse(response.body).success
        ? "success"
        : "retry_unknown";
    },
  },
  policy: {
    /** Inspect the connected wallet, never infer its coverage from unrelated policies in the app. */
    async read(send, walletId): Promise<Pick<ProviderPolicyCheck, "status" | "reason">> {
      const response = await send({ method: "GET", path: privyWalletPath(walletId) });
      if ([401, 403].includes(response.status))
        return { status: "unknown", reason: "access_denied" };
      // Privy answers a rejected credential with this 400, never with 401; the
      // hourly check reads it the same way the credential check does.
      if (response.status === 400) {
        return isPrivyCredentialRefusal(response)
          ? { status: "unknown", reason: "access_denied" }
          : { status: "unknown", reason: "provider_unavailable" };
      }
      if (response.status < 200 || response.status >= 300) {
        return { status: "unknown", reason: "provider_unavailable" };
      }
      // An empty or non-JSON success is Privy failing, not a wallet without a policy.
      if (response.body === null) return { status: "unknown", reason: "provider_unavailable" };
      const parsed = privyWalletPolicyAnswerSchema.safeParse(response.body);
      if (!parsed.success || parsed.data.id !== walletId)
        return { status: "unknown", reason: "unsupported_response" };
      return parsed.data.policy_ids.length > 0
        ? { status: "present", reason: "policy_detected" }
        : { status: "missing", reason: "no_policy" };
    },
  },
} as const satisfies CustodyProviderDefinition;

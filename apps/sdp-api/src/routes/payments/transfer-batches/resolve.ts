import { sumDecimalAmounts } from "@sdp/payments/decimal";
import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { SOL_DECIMALS, SOL_MINT } from "@sdp/types/well-known-tokens";
import { type Address, address } from "@solana/kit";
import type { CounterpartyAccountRow } from "@/db/repositories/counterparty-account.repository";
import { requireProjectId } from "@/lib/auth";
import { badRequest, notFound } from "@/lib/errors";
import { assertCallerMaySignWith } from "@/lib/money-admission";
import { type AppContext, getCounterpartyAccountsRepository } from "@/routes/payments/context";
import { resolveSourceTokenAccount } from "@/routes/payments/token-accounts";
import {
  type ResolvedScope,
  resolveScope,
  resolveWalletByCustodyWalletId,
} from "@/routes/payments/wallets";
import { assertSynchronousCustodyWallet } from "@/services/custody/execution-mode";
import {
  assertPaymentProjectScope,
  assertPositivePaymentAmount,
  isNativePaymentToken,
  normalizePaymentToken,
} from "@/services/payment-operation.service";
import { loadPaymentMint, type PaymentAmountConverter } from "@/services/payments/token-amount";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type {
  ResolvedBatchRequest,
  ResolvedRecipient,
  TokenContext,
  TransferBatchMovementInput,
  TransferBatchRecipientInput,
} from "./types";

/**
 * Parses a recipient amount into token base units, mapping amount-format
 * violations to a 400 response. Every recipient must move positive base units.
 *
 * @param amount - Decimal amount string from the request body.
 * @param toBaseUnits - The batch token's converter from UI amounts to base units.
 * @returns The amount in token base units.
 */
function parseRecipientAmount(amount: string, toBaseUnits: PaymentAmountConverter): bigint {
  const amountBaseUnits = toBaseUnits(assertPositivePaymentAmount(amount));
  if (amountBaseUnits <= 0n) {
    throw badRequest("Recipient amount must be greater than zero");
  }
  return amountBaseUnits;
}

/**
 * Resolves the batch token into transfer parameters: native SOL, or an SPL
 * mint with its token program and the source wallet's associated token account.
 *
 * @param token - "SOL" or an SPL mint address.
 * @param sourceAddress - Source wallet address holding the token.
 * @returns The token context used to build transfer instructions.
 */
async function resolveTokenContext(token: string, sourceAddress: Address): Promise<TokenContext> {
  if (isNativePaymentToken(token)) {
    const { toBaseUnits } = await loadPaymentMint(address(SOL_MINT));
    return {
      kind: "sol",
      token: SOL_MINT,
      decimals: SOL_DECIMALS,
      toBaseUnits,
    };
  }

  const mintAddress = assertValidAddress(token, "token");
  const { tokenProgram, decimals, toBaseUnits } = await loadPaymentMint(mintAddress);
  const sourceTokenAccount = await resolveSourceTokenAccount(sourceAddress, mintAddress, {
    tokenProgram,
    decimals,
  });

  return {
    kind: "spl",
    token,
    decimals,
    mintAddress,
    tokenProgram,
    sourceTokenAccount: sourceTokenAccount.tokenAccount,
    toBaseUnits,
  };
}

/**
 * Reads the Solana wallet address off a counterparty account, rejecting
 * non-crypto and non-Solana accounts with a 400 response.
 *
 * @param account - Counterparty account row referenced by the recipient.
 * @param index - Recipient index, used in error messages.
 * @returns The validated destination address.
 */
function readCryptoWalletAddress(account: CounterpartyAccountRow, index: number): Address {
  if (account.account_kind !== "crypto_wallet") {
    throw badRequest(`recipients.${index}.counterpartyAccountId must be a crypto wallet account`);
  }

  const { network, address } = account.details;
  if (network !== "solana") {
    throw badRequest(`recipients.${index}.counterpartyAccountId must be a Solana wallet account`);
  }
  if (typeof address !== "string") {
    throw badRequest(`recipients.${index}.counterpartyAccountId is missing a wallet address`);
  }

  return assertValidAddress(address, `recipients.${index}.counterpartyAccountId`);
}

/**
 * Resolves recipient inputs against the counterparty accounts `authorize`
 * loaded, normalizing amounts. An account archived since is refused here, as
 * new work, never in the access check.
 *
 * @param params.recipients - Recipient inputs from the request body.
 * @param params.accounts - The named accounts, by id, as authorize loaded them.
 * @param params.tokenContext - The batch token: its decimals and UI-amount converter.
 * @returns Recipients with resolved destination addresses and base-unit amounts.
 */
function resolveRecipients(params: {
  recipients: TransferBatchRecipientInput[];
  accounts: ReadonlyMap<string, CounterpartyAccountRow>;
  tokenContext: TokenContext;
}): ResolvedRecipient[] {
  const { decimals, toBaseUnits } = params.tokenContext;
  return params.recipients.map((recipient, index) => {
    const account = params.accounts.get(recipient.counterpartyAccountId);
    if (account?.status !== "active") {
      throw notFound(`Counterparty account ${recipient.counterpartyAccountId}`);
    }

    const amountBaseUnits = parseRecipientAmount(recipient.amount, toBaseUnits);
    return {
      index,
      externalId: recipient.externalId ?? null,
      counterpartyId: account.counterparty_id,
      counterpartyAccountId: recipient.counterpartyAccountId,
      destinationAddress: readCryptoWalletAddress(account, index),
      amount: formatDecimalAmount(amountBaseUnits, decimals),
      amountBaseUnits,
    };
  });
}

/** What a batch's access check loads: no RPC, no state checks. */
export interface AuthorizedBatchRequest {
  scope: ResolvedScope;
  projectId: string;
  sourceWallet: CustodyWallet;
  sourceAddress: Address;
  /** Every account the recipients name, whatever its status. */
  accounts: ReadonlyMap<string, CounterpartyAccountRow>;
}

/**
 * The access check for a batch (HOO-1918), for create and `/estimate`:
 * project scope, a source wallet the caller may sign with (in its scope, of a
 * purpose that may send), and every named counterparty account in the project
 * and under the counterparty the recipient names. Create runs it before the
 * Idempotency-Key is claimed, so a refused batch writes no failed recipients.
 * Status is state and is checked later, so a request that already ran is
 * still answered.
 *
 * @param retainedCustodyWalletId - Resolve this wallet even when inactive, so a replay of a request that ran is answered.
 */
export async function authorizeBatchRequest(
  c: AppContext,
  input: TransferBatchMovementInput,
  retainedCustodyWalletId?: string
): Promise<AuthorizedBatchRequest> {
  const projectId = requireProjectId(c);
  const scope = await resolveScope(c, retainedCustodyWalletId);
  assertPaymentProjectScope(input.projectId, projectId);

  const sourceWallet = resolveWalletByCustodyWalletId(scope.wallets, input.sourceCustodyWalletId);
  assertCallerMaySignWith(scope.auth, sourceWallet, "payments.transfer_batch");

  const sourceAddress = assertValidAddress(sourceWallet.publicKey, "source");

  const rows = await getCounterpartyAccountsRepository(c).listCounterpartyAccountsByIdsInProject({
    counterpartyAccountIds: [...new Set(input.recipients.map((r) => r.counterpartyAccountId))],
    organizationId: scope.auth.organizationId,
    projectId,
    status: "any",
  });
  const accounts = new Map(rows.map((account) => [account.id, account]));
  for (const recipient of input.recipients) {
    const account = accounts.get(recipient.counterpartyAccountId);
    if (
      !account ||
      (recipient.counterpartyId && account.counterparty_id !== recipient.counterpartyId)
    ) {
      throw notFound(`Counterparty account ${recipient.counterpartyAccountId}`);
    }
  }
  return { scope, projectId, sourceWallet, sourceAddress, accounts };
}

/**
 * What a batch moves, resolved after its access check: the token context (RPC)
 * and each recipient's destination and amount. New work only; a replay never
 * reaches it.
 */
export async function resolveBatchMovement(
  c: AppContext,
  input: TransferBatchMovementInput,
  authorized: AuthorizedBatchRequest
): Promise<ResolvedBatchRequest> {
  const sourceProvider = await assertSynchronousCustodyWallet(c.env, {
    organizationId: authorized.scope.auth.organizationId,
    projectId: authorized.projectId,
    custodyWalletId: authorized.sourceWallet.id,
  });
  const token = normalizePaymentToken(input.token);
  const rpc = createClusterRpc();
  const tokenContext = await resolveTokenContext(token, authorized.sourceAddress);
  const recipients = resolveRecipients({
    recipients: input.recipients,
    accounts: authorized.accounts,
    tokenContext,
  });
  return {
    scope: authorized.scope,
    projectId: authorized.projectId,
    sourceWallet: authorized.sourceWallet,
    sourceProvider,
    sourceAddress: authorized.sourceAddress,
    tokenContext,
    recipients,
    totalAmount: sumDecimalAmounts(recipients.map((recipient) => recipient.amount)),
    rpc,
  };
}

/**
 * Resolves and authorizes a transfer-batch request in one go, for the estimate.
 *
 * @param c - Request context.
 * @param input - Parsed create/estimate request body.
 * @returns Everything the estimate path needs to build transactions.
 */
export async function resolveBatchRequest(
  c: AppContext,
  input: TransferBatchMovementInput
): Promise<ResolvedBatchRequest> {
  return resolveBatchMovement(c, input, await authorizeBatchRequest(c, input));
}

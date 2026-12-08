import type { CounterpartyRow } from "@sdp/payments/counterparty";
import { assertValidAddress } from "@sdp/solana/address";
import type { Address } from "@solana/kit";
import type { CounterpartyAccountRow } from "@/db/repositories/counterparty-account.repository";
import {
  createCounterpartiesRepository,
  createCounterpartyAccountsRepository,
} from "@/db/repositories/repository-factory";
import { badRequest, notFound } from "@/lib/errors";
import { createTenantScope } from "@/lib/tenant-scope";
import type { Env } from "@/types/env";

export interface ResolvedSolanaCounterpartyAccount {
  counterparty: CounterpartyRow;
  account: CounterpartyAccountRow;
  destinationAddress: Address;
}

/** What a counterparty account is resolved for, worded into its refusals. */
export interface CounterpartyAccountUse {
  subject: string;
  requirement: string;
}

/** A recurring payment's destination account. */
export const RECURRING_PAYMENT_ACCOUNT_USE: CounterpartyAccountUse = {
  subject: "creating a recurring payment",
  requirement: "Recurring payments require a crypto_wallet counterparty account",
};

/**
 * Reads the Solana address out of a `crypto_wallet` counterparty account's
 * details JSONB, refusing any shape that is not `network = "solana"` plus a
 * string `address`.
 *
 * @param details - The account row's `details` column.
 * @returns The branded Solana address the account links to.
 */
export function readSolanaCryptoWalletAddress(details: Record<string, unknown>): Address {
  if (details.network !== "solana" || typeof details.address !== "string") {
    throw badRequest(
      'counterpartyAccountId must reference a crypto_wallet account with details.network = "solana" and details.address'
    );
  }

  return assertValidAddress(details.address, "details.address");
}

export async function resolveSolanaCounterpartyAccount(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  counterpartyId: string;
  counterpartyAccountId: string;
  /** What the account is for, in the refusals. */
  use: CounterpartyAccountUse;
}): Promise<ResolvedSolanaCounterpartyAccount> {
  const { use } = input;
  const scope = createTenantScope({
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  const counterparty = await createCounterpartiesRepository(input.env, scope).getCounterpartyById({
    counterpartyId: input.counterpartyId,
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  if (!counterparty) {
    throw notFound("Counterparty");
  }
  if (counterparty.status !== "active") {
    throw badRequest(`Counterparty must be active before ${use.subject}`);
  }

  const account = await createCounterpartyAccountsRepository(
    input.env,
    scope
  ).getCounterpartyAccountById({
    counterpartyAccountId: input.counterpartyAccountId,
    counterpartyId: input.counterpartyId,
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  if (!account) {
    throw notFound("Counterparty account");
  }
  if (account.status !== "active") {
    throw badRequest(`Counterparty account must be active before ${use.subject}`);
  }
  if (account.account_kind !== "crypto_wallet") {
    throw badRequest(use.requirement);
  }

  return {
    counterparty,
    account,
    destinationAddress: readSolanaCryptoWalletAddress(account.details),
  };
}

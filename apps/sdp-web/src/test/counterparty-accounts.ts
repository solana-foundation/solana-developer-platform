import type { CounterpartyAccount } from "@sdp/types/counterparties";
import { SANDBOX_PROJECT } from "@/test/projects";

export function cryptoWalletAccount(
  account: Pick<CounterpartyAccount, "id" | "counterpartyId" | "label" | "details">
): CounterpartyAccount {
  return {
    ...account,
    organizationId: SANDBOX_PROJECT.organizationId,
    projectId: SANDBOX_PROJECT.id,
    accountKind: "crypto_wallet",
    providerAccountData: {},
    status: "active",
    createdAt: "2026-10-20T00:00:00.000Z",
    updatedAt: "2026-10-20T00:00:00.000Z",
  };
}

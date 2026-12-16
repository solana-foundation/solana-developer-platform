import type { DestinationState } from "@sdp/custody/provider";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/addresses";
import { getDb } from "@/db/client";
import {
  createCounterpartiesRepository,
  createCounterpartyAccountsRepository,
} from "@/db/repositories/repository-factory";
import { getAuth, requireProjectId, walletAccessAllows } from "@/lib/auth";
import { badRequest, conflict, notFound } from "@/lib/errors";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import type { AppContext } from "@/routes/payments/context";
import type {
  CustodyTransferHandle,
  CustodyTransferProposer,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";

/**
 * Pay's Fireblocks destination advisory. It resolves the wallet through the custody waist, as the
 * payment itself will (PRO-2435 D2), so the advisory and the payment share one availability
 * check and one asset rule, and no Fireblocks credential leaves the waist.
 */
export interface FireblocksDestinationInput {
  walletId: string;
  counterpartyId: string;
  accountId: string;
  token: string;
  address: string;
}
export interface FireblocksDestinationResult {
  state: DestinationState;
  assetId: string;
}
function destinationAdvisor(
  handle: CustodyTransferHandle
): Pick<CustodyTransferProposer, "checkDestination"> {
  switch (handle.kind) {
    case "signer":
      throw badRequest("An active Fireblocks BYOK wallet is required");
    case "transfer_proposer":
      if (handle.proposer.provider !== "fireblocks")
        throw badRequest("An active Fireblocks BYOK wallet is required");
      return { checkDestination: handle.proposer.checkDestination };
    default: {
      const unhandled: never = handle;
      throw new Error(`Unhandled transfer handle: ${JSON.stringify(unhandled)}`);
    }
  }
}

async function resolveFireblocksDestinationContext(
  c: AppContext,
  input: FireblocksDestinationInput
) {
  const { organizationId } = getAuth(c);
  const projectId = requireProjectId(c);
  if (!walletAccessAllows(getAuth(c).walletAccess, input.walletId))
    throw notFound("Custody wallet");
  const custody = new CustodyRuntimeTargets(getDb(c.env), c.env);
  const handle = await custody.transferHandle<"payments">(
    { organizationId, projectId, custodyWalletId: input.walletId },
    "payments.transfer"
  );
  const advisor = destinationAdvisor(handle);
  const [account, contact] = await Promise.all([
    createCounterpartyAccountsRepository(
      c.env,
      getRequestTenantScope(c)
    ).getCounterpartyAccountById({
      counterpartyAccountId: input.accountId,
      counterpartyId: input.counterpartyId,
      organizationId,
      projectId,
    }),
    createCounterpartiesRepository(c.env, getRequestTenantScope(c)).getCounterpartyById({
      counterpartyId: input.counterpartyId,
      organizationId,
      projectId,
    }),
  ]);
  if (!account || !contact || account.status !== "active" || contact.status !== "active")
    throw notFound("Contact address");
  const address = account.details.address;
  if (
    account.account_kind !== "crypto_wallet" ||
    account.details.network !== "solana" ||
    typeof address !== "string" ||
    !isAddress(address)
  )
    throw badRequest("A Solana contact address is required");
  if (address !== input.address)
    throw conflict("Contact address changed. Select the destination again.");
  return { advisor, address };
}
export async function checkFireblocksDestination(
  c: AppContext,
  input: FireblocksDestinationInput
): Promise<FireblocksDestinationResult> {
  const { advisor, address } = await resolveFireblocksDestinationContext(c, input);
  return advisor.checkDestination({
    token: input.token,
    native: input.token === "SOL" || input.token === SOL_MINT,
    address,
  });
}

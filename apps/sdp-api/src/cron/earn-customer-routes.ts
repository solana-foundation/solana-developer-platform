import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getChainHeight } from "@sdp/rpc/solana";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import { getDb } from "@/db/client";
import {
  claimCustomerRoutes,
  reconcileCustomerRoutes,
} from "@/db/repositories/earn-customer-routes.repository";
import { isEarnEnabled } from "@/lib/feature-flags";
import { isEarnServed } from "@/lib/private-preview";
import {
  hydrateVaultPositions,
  markVaultPositionRowsRead,
} from "@/routes/earn/handlers/vault-position-hydration";
import { observeOwnerTransactions } from "@/services/earn/observe-owner-transactions";
import type { Env } from "@/types/env";
import { defineCron } from "./define-cron";
import { whileEarnServed } from "./earn-served";

/** Keep membership only. Customers reads amounts live with the other positions. */
export async function refreshEarnCustomerRoutes(env: Env) {
  const db = getDb(env);
  const routes = await claimCustomerRoutes(
    db,
    currentClusterScope().environment,
    !isEarnEnabled(env)
  );
  if (!routes.length) return;
  // Never retire an empty route while a preparation can still land or from
  // a balance read older than the bank that established blockhash expiry.
  const height = await getChainHeight(createClusterRpc({ timeoutMs: 2_000 }), "finalized");
  const live = await hydrateVaultPositions(
    { env },
    routes.map((route) => ({
      id: route.build_id,
      ownerAddress: route.owner_address,
      provider: route.provider,
      providerReference: route.vault_address,
      tokenMint: route.token_mint,
      shareMint: route.share_mint,
    })),
    {
      sourceType: "address",
      rowsReadAt: markVaultPositionRowsRead(),
      commitment: "finalized",
      minimumSlotByPositionId: new Map(
        routes.map((route) => [route.build_id, Number(height.absoluteSlot)])
      ),
    }
  );
  const observations = routes.flatMap(
    ({ build_id, lease, close_on_zero, last_valid_block_height }) => {
      const balance = live.get(build_id);
      if (!balance) return [];
      return [
        {
          build_id,
          lease,
          close_on_zero,
          held: !isEarnVaultHoldingEmpty(balance),
          expired: height.blockHeight > BigInt(last_valid_block_height),
        },
      ];
    }
  );
  await reconcileCustomerRoutes(db, observations);
  const missing = routes.length - observations.length;
  if (missing > 0) throw new Error(`Could not read ${missing} Earn customer routes`);
}

export const earnCustomerRoutesCron = defineCron({
  name: "refresh-earn-customer-routes",
  schedule: "* * * * *",
  scope: "cluster",
  effect: "observes",
  enabled: isEarnServed,
  run: whileEarnServed("refresh-earn-customer-routes", refreshEarnCustomerRoutes),
});

/** Receipt history uses a separate queue so a slow RPC cannot stall balances. */
export const observeOwnerTransactionsCron = defineCron({
  name: "observe-earn-owner-transactions",
  schedule: "* * * * *",
  scope: "cluster",
  effect: "observes",
  enabled: isEarnServed,
  run: whileEarnServed("observe-earn-owner-transactions", observeOwnerTransactions),
});

/**
 * Dashboard-only wallet routes: refused to API keys and kept out of the OpenAPI documents.
 */

import { Hono } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { requireHumanSession } from "@/middleware/human-session";
import { meteredQuota } from "@/middleware/metered-quota";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import { streamWalletBalances } from "@/routes/custody/handlers/balance-stream";
import { getWalletFaucetAssets, requestWalletFaucet } from "@/routes/custody/handlers/faucet";
import type { Env } from "@/types/env";
import { authorizeWalletFaucet } from "./access";
import { walletFaucetSchema, walletIdParamsSchema } from "./schemas";

export const internalWallets = new Hono<{ Bindings: Env }>();

internalWallets.use("*", unifiedAuthMiddleware());
internalWallets.use("*", requireHumanSession());
internalWallets.use("*", projectContextMiddleware());

// Which tokens SDP requests itself here; the dashboard links the rest to their own faucets.
internalWallets.get("/faucet", requireAction("wallets.read"), getWalletFaucetAssets);

internalWallets.post(
  "/:walletId/faucet",
  requireAction("wallets.execute"),
  validateParams(walletIdParamsSchema),
  validateBody(walletFaucetSchema),
  authorize(authorizeWalletFaucet),
  // One press can walk the devnet pool and poll its status: the org ceiling
  // keeps one tenant from draining the shared faucet providers. The handler
  // also meters issuer drips per wallet and asset.
  meteredQuota({ name: "wallet-faucet", actorMax: 5, orgMax: 20 }),
  requestWalletFaucet
);

// The wallet page's live balances: pushed when the cron chain watcher sees a change (PRO-2729).
internalWallets.get(
  "/:walletId/balance-stream",
  requireAction("wallets.read"),
  validateParams(walletIdParamsSchema),
  // Each stream reads the chain on connect and after every change: cap opens per actor and org.
  // A tab reconnects about every 4.5 min, so this leaves room for many tabs and retries.
  meteredQuota({ name: "wallet-balance-stream", actorMax: 20, orgMax: 120 }),
  streamWalletBalances
);

import { Hono } from "hono";
import { requireModuleForOrganization } from "@/lib/private-preview";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireModule } from "@/middleware/require-module";
import type { Env } from "@/types/env";
import { paymentRequests } from "./payment-requests";
import { ramps } from "./ramps";
import { recurringPayments } from "./recurring-payments";
import { subscriptionPlans } from "./subscription-plans";
import { subscriptions } from "./subscriptions";
import { transferBatches } from "./transfer-batches";
import { transfers } from "./transfers";
import { walletBalances } from "./wallet-balances";

export const payments = new Hono<{ Bindings: Env }>();

payments.use("/ramps/*", requireModule("ramps"));
payments.use("/subscription-plans/*", requireModule("subscriptions"));
payments.use("/subscriptions/*", requireModule("subscriptions"));
payments.use("*", unifiedAuthMiddleware());
// Subscriptions is a private preview on stable deployments: nothing below runs for an
// organization that is not allowlisted (lib/private-preview.ts).
payments.use("/subscription-plans/*", requireModuleForOrganization("subscriptions"));
payments.use("/subscriptions/*", requireModuleForOrganization("subscriptions"));
payments.use("*", projectContextMiddleware());

payments.route("/transfers", transfers);
payments.route("/transfer-batches", transferBatches);
payments.route("/requests", paymentRequests);
payments.route("/recurring-payments", recurringPayments);
payments.route("/subscription-plans", subscriptionPlans);
payments.route("/subscriptions", subscriptions);
payments.route("/wallets", walletBalances);
payments.route("/ramps", ramps);

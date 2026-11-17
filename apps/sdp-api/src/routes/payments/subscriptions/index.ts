import { Hono } from "hono";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import {
  authorizeExistingSubscription,
  authorizeSubscriptionCreate,
} from "@/routes/payments/access";
import type { Env } from "@/types/env";
import {
  buildSubscriptionAuthorizationTransaction,
  createSubscription,
  getSubscription,
  listSubscriptionCollectionAttempts,
  listSubscriptions,
  prepareCancelSubscription,
  prepareResumeSubscription,
  prepareSubscriptionCollection,
  submitSubscriptionTransaction,
} from "./handlers";
import {
  buildSubscriptionTransactionSchema,
  createSubscriptionSchema,
  preparedTransactionParamsSchema,
  prepareSubscriptionCollectionSchema,
  prepareSubscriptionLifecycleSchema,
  submitSubscriptionTransactionSchema,
  subscriptionIdParamsSchema,
} from "./schemas";

export const subscriptions = new Hono<{ Bindings: Env }>();

subscriptions.post(
  "/",
  requireAction("subscriptions.manage"),
  validateBody(createSubscriptionSchema),
  authorize(authorizeSubscriptionCreate),
  idempotent({ key: "accepted", serverErrors: "store" }),
  createSubscription
);
subscriptions.get("/", requireAction("subscriptions.read"), listSubscriptions);
subscriptions.post(
  "/:subscriptionId/authorization-transactions",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(buildSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  // A live build is answered again, so a 5xx re-runs safely.
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  buildSubscriptionAuthorizationTransaction
);
subscriptions.post(
  "/:subscriptionId/prepared-transactions/:transactionId/submit",
  requireAction("subscriptions.execute"),
  validateParams(preparedTransactionParamsSchema),
  validateBody(submitSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  // A submitted build answers as it stands for the same signed bytes, so a 5xx re-runs safely.
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  submitSubscriptionTransaction
);
subscriptions.post(
  "/:subscriptionId/cancel/build-unsigned-transaction",
  requireAction("subscriptions.manage"),
  validateBody(prepareSubscriptionLifecycleSchema),
  prepareCancelSubscription
);
subscriptions.post(
  "/:subscriptionId/resume/build-unsigned-transaction",
  requireAction("subscriptions.execute"),
  validateBody(prepareSubscriptionLifecycleSchema),
  prepareResumeSubscription
);
subscriptions.post(
  "/:subscriptionId/collect/build-unsigned-transaction",
  requireAction("subscriptions.execute"),
  validateBody(prepareSubscriptionCollectionSchema),
  prepareSubscriptionCollection
);
subscriptions.get("/:subscriptionId", requireAction("subscriptions.read"), getSubscription);
subscriptions.get(
  "/:subscriptionId/collection-attempts",
  requireAction("subscriptions.read"),
  listSubscriptionCollectionAttempts
);

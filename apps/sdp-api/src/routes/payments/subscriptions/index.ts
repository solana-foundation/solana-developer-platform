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
  buildSubscriptionCancelTransaction,
  buildSubscriptionResumeTransaction,
  cancelSubscriptionRoute,
  createSubscription,
  getSubscription,
  listSubscriptionCollectionAttempts,
  listSubscriptions,
  prepareSubscriptionCollection,
  submitSubscriptionTransaction,
} from "./handlers";
import {
  buildSubscriptionTransactionSchema,
  cancelSubscriptionSchema,
  createSubscriptionSchema,
  preparedTransactionParamsSchema,
  prepareSubscriptionCollectionSchema,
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
  "/:subscriptionId/authorize/build-unsigned-transaction",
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
  validateParams(subscriptionIdParamsSchema),
  validateBody(buildSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  buildSubscriptionCancelTransaction
);
subscriptions.post(
  "/:subscriptionId/resume/build-unsigned-transaction",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(buildSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  buildSubscriptionResumeTransaction
);
subscriptions.post(
  "/:subscriptionId/cancel",
  requireAction("subscriptions.manage"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(cancelSubscriptionSchema),
  authorize(authorizeExistingSubscription),
  // A canceled subscription answers as it is, so a 5xx re-runs safely.
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  cancelSubscriptionRoute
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

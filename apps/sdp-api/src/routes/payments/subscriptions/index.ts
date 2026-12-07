import { Hono } from "hono";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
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
  submitSubscriptionCancelTransaction,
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

/** A subscriber build reads the chain; a submit spends a sponsor signature. */
const SUBSCRIBER_BUILD_QUOTA = { name: "subscription-subscriber-build", actorMax: 60, orgMax: 200 };
const SUBSCRIBER_SUBMIT_QUOTA = {
  name: "subscription-subscriber-submit",
  actorMax: 60,
  orgMax: 200,
};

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
  meteredQuota(SUBSCRIBER_BUILD_QUOTA),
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
  meteredQuota(SUBSCRIBER_SUBMIT_QUOTA),
  submitSubscriptionTransaction
);
// An exit takes `manage`, so a key that can no longer execute can still finish a cancel it built.
subscriptions.post(
  "/:subscriptionId/cancel/prepared-transactions/:transactionId/submit",
  requireAction("subscriptions.manage"),
  validateParams(preparedTransactionParamsSchema),
  validateBody(submitSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  // A submitted build answers as it stands for the same signed bytes, so a 5xx re-runs safely.
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  meteredQuota(SUBSCRIBER_SUBMIT_QUOTA),
  submitSubscriptionCancelTransaction
);
subscriptions.post(
  "/:subscriptionId/cancel/build-unsigned-transaction",
  requireAction("subscriptions.manage"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(buildSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  meteredQuota(SUBSCRIBER_BUILD_QUOTA),
  buildSubscriptionCancelTransaction
);
subscriptions.post(
  "/:subscriptionId/resume/build-unsigned-transaction",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(buildSubscriptionTransactionSchema),
  authorize(authorizeExistingSubscription),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  meteredQuota(SUBSCRIBER_BUILD_QUOTA),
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

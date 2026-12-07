import { Hono } from "hono";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { replayFromRecord } from "@/middleware/movement-steps";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import {
  authorizeExistingSubscription,
  authorizeSubscriptionCollect,
  authorizeSubscriptionCreate,
} from "@/routes/payments/access";
import type { Env } from "@/types/env";
import {
  buildSubscriptionAuthorizationTransaction,
  buildSubscriptionCancelTransaction,
  buildSubscriptionResumeTransaction,
  cancelSubscriptionRoute,
  collectSubscriptionRoute,
  createSubscription,
  findSubscriptionCollectReplay,
  getSubscription,
  listSubscriptionCollectionAttempts,
  listSubscriptions,
  submitSubscriptionCancelTransaction,
  submitSubscriptionTransaction,
  unpauseSubscriptionRoute,
} from "./handlers";
import {
  buildSubscriptionTransactionSchema,
  cancelSubscriptionSchema,
  collectSubscriptionSchema,
  createSubscriptionSchema,
  preparedTransactionParamsSchema,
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

/** A collection asks the plan's collector custody and the sponsor to sign. */
const SUBSCRIPTION_COLLECT_QUOTA = { name: "subscription-collect", actorMax: 30, orgMax: 100 };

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
  "/:subscriptionId/collect",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(collectSubscriptionSchema),
  authorize(authorizeSubscriptionCollect),
  // The attempt carries the key, so a 5xx re-runs and the attempt answers.
  idempotent({ key: "required", serverErrors: "rerun", recovery: "record" }),
  replayFromRecord(findSubscriptionCollectReplay),
  // Meters only new collections: a replay or the attempt's answer has exited by now.
  meteredQuota(SUBSCRIPTION_COLLECT_QUOTA),
  collectSubscriptionRoute
);
// Unpausing makes the subscription due at once, and the collect job then charges it under the
// mandate: the same grant and collector wallet scope as a collection.
subscriptions.post(
  "/:subscriptionId/unpause",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionIdParamsSchema),
  validateBody(cancelSubscriptionSchema),
  authorize(authorizeSubscriptionCollect),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  unpauseSubscriptionRoute
);
subscriptions.get("/:subscriptionId", requireAction("subscriptions.read"), getSubscription);
subscriptions.get(
  "/:subscriptionId/collection-attempts",
  requireAction("subscriptions.read"),
  listSubscriptionCollectionAttempts
);

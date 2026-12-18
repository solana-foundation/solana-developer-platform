import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/test/helpers/env";

const state = vi.hoisted(() => ({
  submitted: [] as Record<string, unknown>[],
  outcomes: {} as Record<string, "succeeded" | "failed" | "pending" | "expired">,
  finished: [] as Record<string, unknown>[],
  rebroadcast: [] as string[],
  reconciled: [] as string[],
  touched: [] as string[],
  stalePlans: [] as Record<string, unknown>[],
  recovered: [] as string[],
  recoveryChecked: [] as string[],
  staleSubmitting: [] as Record<string, unknown>[],
  expired: [] as string[],
  subscriptionWrites: [] as Record<string, unknown>[],
  blockHeight: 100n,
}));

vi.mock("@sdp/rpc/scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/scope")>()),
  currentClusterScope: () => ({ environment: "sandbox", projectId: null }),
}));
vi.mock("@sdp/rpc/solana", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/solana")>()),
  getChainHeight: async () => ({ blockHeight: state.blockHeight }),
}));
vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({
    sendTransaction: (bytes: string) => ({
      send: async () => {
        state.rebroadcast.push(bytes);
      },
    }),
  }),
}));
// The shared absence proof has its own tests; this reads its verdict per send.
vi.mock("@/services/payments/recurring-payments/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/payments/recurring-payments/shared")>()),
  readSavedSend: async (_rpc: unknown, send: { signature: string }) => {
    const outcome = state.outcomes[send.signature];
    if (outcome === undefined) throw new Error("rpc down");
    return outcome;
  },
}));
vi.mock("@/db/repositories/payment-subscriptions.repository.postgres", () => ({
  createPostgresPaymentSubscriptionsRepository: () => ({
    listSubmittedPreparedTransactions: async () => state.submitted,
    finishPreparedTransaction: async (input: Record<string, unknown>) => {
      state.finished.push(input);
      return input;
    },
    touchSubmittedPreparedTransaction: async (input: { id: string }) => {
      state.touched.push(input.id);
      return input;
    },
    listReconcilableDirectSubscriptions: async () => [],
    listStaleActivatingPlans: async () => state.stalePlans,
    markPlanActivationRecoveryChecked: async ({ planId }: { planId: string }) => {
      state.recoveryChecked.push(planId);
    },
    listStaleSubmittingPreparedTransactions: async () => state.staleSubmitting,
    expirePreparedTransaction: async (input: { id: string }) => {
      state.expired.push(input.id);
      return input;
    },
    getPlanById: async () => null,
    updateSubscription: async (input: Record<string, unknown>) => {
      state.subscriptionWrites.push(input);
      return input;
    },
  }),
}));
vi.mock("@/services/payments/subscriptions/plan-activation", () => ({
  ACTIVATION_CLAIM_TTL_MS: 15 * 60 * 1000,
  recoverStaleActivation: async ({ plan }: { plan: { id: string; outcome: string } }) => {
    state.recovered.push(plan.id);
    return plan.outcome;
  },
}));
vi.mock("@/services/payments/subscriptions/lifecycle", () => ({
  reconcileDirectSubscription: async ({ subscription }: { subscription: { id: string } }) => {
    state.reconciled.push(subscription.id);
  },
}));

const { reconcileSubscriptions } = await import("./reconcile-subscriptions");

function submitted(
  id: string,
  lastValidBlockHeight: string,
  operation = "cancel",
  submittedAt = new Date().toISOString()
) {
  return {
    id,
    operation,
    submitted_at: submittedAt,
    organization_id: "org_test",
    project_id: "prj_test",
    subscription_id: `psub_${id}`,
    signature: `sig_${id}`,
    signed_transaction: `bytes_${id}`,
    last_valid_block_height: lastValidBlockHeight,
  };
}

describe("reconcileSubscriptions", () => {
  beforeEach(() => {
    state.submitted = [];
    state.outcomes = {};
    state.finished = [];
    state.rebroadcast = [];
    state.reconciled = [];
    state.touched = [];
    state.stalePlans = [];
    state.recovered = [];
    state.recoveryChecked = [];
    state.staleSubmitting = [];
    state.expired = [];
    state.subscriptionWrites = [];
    state.blockHeight = 100n;
  });

  it("records landed sends, fails only proven-failed or proven-expired ones, and rebroadcasts the rest", async () => {
    state.submitted = [
      submitted("confirmed", "150"),
      submitted("failed", "150"),
      submitted("expired", "90"),
      submitted("landing", "150"),
    ];
    state.outcomes = {
      sig_confirmed: "succeeded",
      sig_failed: "failed",
      sig_expired: "expired",
      sig_landing: "pending",
    };
    const result = await reconcileSubscriptions(env);
    expect(state.finished.map((row) => [row.id, row.status])).toEqual([
      ["confirmed", "confirmed"],
      ["failed", "failed"],
      ["expired", "failed"],
    ]);
    expect(state.rebroadcast).toEqual(["bytes_landing"]);
    expect(result).toMatchObject({ confirmed: 1, failed: 2, rebroadcast: 1, errors: 0 });
    // Only the one with no verdict goes to the back of the queue.
    expect(state.touched).toEqual(["landing"]);
  });

  it("stamps a send whose read failed, so the queue rotates past it", async () => {
    state.submitted = [submitted("unreadable", "150")];
    const result = await reconcileSubscriptions(env);
    expect(state.finished).toEqual([]);
    expect(state.touched).toEqual(["unreadable"]);
    expect(result).toMatchObject({ errors: 1 });
  });

  it("returns a failed or expired authorize's subscription to pending, and only an authorize's", async () => {
    state.submitted = [
      submitted("authorize_failed", "150", "authorize"),
      submitted("authorize_expired", "90", "authorize"),
      submitted("authorize_confirmed", "150", "authorize"),
      submitted("cancel_failed", "150"),
    ];
    state.outcomes = {
      sig_authorize_failed: "failed",
      sig_authorize_expired: "expired",
      sig_authorize_confirmed: "succeeded",
      sig_cancel_failed: "failed",
    };
    await reconcileSubscriptions(env);
    expect(state.finished.map((row) => [row.id, row.subscriptionMove])).toEqual([
      ["authorize_failed", { from: "authorizing", to: "pending_authorization" }],
      ["authorize_expired", { from: "authorizing", to: "pending_authorization" }],
      ["authorize_confirmed", null],
      ["cancel_failed", null],
    ]);
  });

  it("returns an authorizing subscription to pending once its unproven authorize is past the timeout", async () => {
    const longAgo = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    state.submitted = [
      submitted("authorize_recent", "150", "authorize"),
      submitted("authorize_stale", "150", "authorize", longAgo),
      submitted("cancel_stale", "150", "cancel", longAgo),
    ];
    state.outcomes = {
      sig_authorize_recent: "pending",
      sig_authorize_stale: "pending",
      sig_cancel_stale: "pending",
    };
    const result = await reconcileSubscriptions(env);
    // The build is left submitted, and still read and rebroadcast.
    expect(state.finished).toEqual([]);
    expect(state.touched).toEqual(["authorize_recent", "authorize_stale", "cancel_stale"]);
    expect(state.subscriptionWrites).toEqual([
      expect.objectContaining({
        subscriptionId: "psub_authorize_stale",
        status: "pending_authorization",
        expectedStatus: "authorizing",
      }),
    ]);
    expect(result).toMatchObject({ authorizationsTimedOut: 1, errors: 0 });
  });

  it("times out an authorizing subscription even while its authorize's read keeps failing", async () => {
    const longAgo = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    // No outcome: the signature read throws.
    state.submitted = [submitted("authorize_unreadable", "150", "authorize", longAgo)];
    const result = await reconcileSubscriptions(env);
    // The build keeps its saved send for later checks; the subscription stops waiting on it.
    expect(state.finished).toEqual([]);
    expect(state.touched).toEqual(["authorize_unreadable"]);
    expect(state.subscriptionWrites).toEqual([
      expect.objectContaining({
        subscriptionId: "psub_authorize_unreadable",
        status: "pending_authorization",
        expectedStatus: "authorizing",
      }),
    ]);
    expect(result).toMatchObject({ authorizationsTimedOut: 1, errors: 1 });
  });

  it("settles plans an activation left activating, counting the ones it moved", async () => {
    state.stalePlans = [
      { id: "psp_released", outcome: "released" },
      { id: "psp_pending", outcome: "pending" },
      { id: "psp_activated", outcome: "activated" },
      { id: "psp_returned", outcome: "returned" },
    ];
    const result = await reconcileSubscriptions(env);
    expect(state.recovered).toEqual([
      "psp_released",
      "psp_pending",
      "psp_activated",
      "psp_returned",
    ]);
    expect(result).toMatchObject({ plansRecovered: 3, errors: 0 });
    // Only the plan the chain could not settle goes to the back of the queue.
    expect(state.recoveryChecked).toEqual(["psp_pending"]);
  });

  it("expires a build a dead submit left submitting only once its blockhash passed", async () => {
    state.blockHeight = 120n;
    state.staleSubmitting = [submitted("still_live", "150"), submitted("past", "110")];
    const result = await reconcileSubscriptions(env);
    expect(state.expired).toEqual(["past"]);
    expect(result).toMatchObject({ expired: 1 });
  });
});

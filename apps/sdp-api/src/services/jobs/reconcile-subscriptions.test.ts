import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/test/helpers/env";

const state = vi.hoisted(() => ({
  submitted: [] as Record<string, unknown>[],
  outcomes: {} as Record<string, "succeeded" | "failed" | "pending" | "expired">,
  finished: [] as Record<string, unknown>[],
  rebroadcast: [] as string[],
  reconciled: [] as string[],
  touched: [] as string[],
}));

vi.mock("@sdp/rpc/scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/scope")>()),
  currentClusterScope: () => ({ environment: "sandbox", projectId: null }),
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
    getPlanById: async () => null,
  }),
}));
vi.mock("@/services/payments/subscriptions/lifecycle", () => ({
  reconcileDirectSubscription: async ({ subscription }: { subscription: { id: string } }) => {
    state.reconciled.push(subscription.id);
  },
}));

const { reconcileSubscriptions } = await import("./reconcile-subscriptions");

function submitted(id: string, lastValidBlockHeight: string) {
  return {
    id,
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
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/test/helpers/env";

const state = vi.hoisted(() => ({
  submitted: [] as Record<string, unknown>[],
  statuses: [] as unknown[],
  height: 100n,
  finished: [] as Record<string, unknown>[],
  rebroadcast: [] as string[],
  reconciled: [] as string[],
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
vi.mock("@sdp/rpc/solana", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/solana")>()),
  getSignatureStatuses: async () => state.statuses,
  getChainHeight: async () => ({ blockHeight: state.height, absoluteSlot: 0n }),
}));
vi.mock("@/db/repositories/payment-subscriptions.repository.postgres", () => ({
  createPostgresPaymentSubscriptionsRepository: () => ({
    listSubmittedPreparedTransactions: async () => state.submitted,
    finishPreparedTransaction: async (input: Record<string, unknown>) => {
      state.finished.push(input);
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
    state.statuses = [];
    state.height = 100n;
    state.finished = [];
    state.rebroadcast = [];
    state.reconciled = [];
  });

  it("records confirmed and failed sends, fails expired ones, and rebroadcasts the rest", async () => {
    state.submitted = [
      submitted("confirmed", "150"),
      submitted("failed", "150"),
      submitted("expired", "90"),
      submitted("landing", "150"),
    ];
    state.statuses = [
      { confirmationStatus: "confirmed", err: null },
      { confirmationStatus: "confirmed", err: { InstructionError: [0, { Custom: 508 }] } },
      null,
      null,
    ];
    const result = await reconcileSubscriptions(env);
    expect(state.finished.map((row) => [row.id, row.status])).toEqual([
      ["confirmed", "confirmed"],
      ["failed", "failed"],
      ["expired", "failed"],
    ]);
    expect(state.rebroadcast).toEqual(["bytes_landing"]);
    expect(result).toMatchObject({ confirmed: 1, failed: 2, rebroadcast: 1, errors: 0 });
  });
});

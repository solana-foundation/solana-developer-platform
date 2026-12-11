import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentMoneyPrincipal } from "@/lib/money-principal";
import { env } from "@/test/helpers/env";

const state = vi.hoisted(() => ({
  due: [] as Record<string, unknown>[],
  recoverable: [] as Record<string, unknown>[],
  recoverableQuery: null as null | { staleBefore: string },
  orphaned: [] as Record<string, unknown>[],
  settledOrphans: [] as string[],
  touchedOrphans: [] as string[],
  plans: new Map<string, Record<string, unknown>>(),
  wallets: new Map<string, Record<string, unknown>>(),
  calls: [] as { subscriptionId: string; principal: unknown; walletId: string }[],
  /** Subscriptions whose held attempt recovery resolves without a collector. */
  heldRecoveries: new Set<string>(),
  /** Subscriptions whose collection throws before recording an attempt. */
  failing: new Set<string>(),
  deferred: [] as { subscriptionId: string; retryAt: string }[],
}));

vi.mock("@sdp/rpc/scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/scope")>()),
  currentClusterScope: () => ({ environment: "sandbox", projectId: null }),
}));
vi.mock("@/db/repositories/payment-subscriptions.repository.postgres", () => ({
  createPostgresPaymentSubscriptionsRepository: () => ({
    listDueDirectSubscriptions: async () => state.due,
    listOrphanedDirectCollectionSends: async () => state.orphaned,
    listRecoverableDirectCollections: async (query: { staleBefore: string }) => {
      state.recoverableQuery = query;
      return state.recoverable;
    },
    getPlanById: async ({ planId }: { planId: string }) => state.plans.get(planId) ?? null,
    deferDirectCollection: async (input: { subscriptionId: string; retryAt: string }) => {
      state.deferred.push({ subscriptionId: input.subscriptionId, retryAt: input.retryAt });
    },
  }),
}));
vi.mock("@/services/custody/signing/custody-runtime-target", () => ({
  CustodyRuntimeTargets: class {
    async findOperationalWalletById({ custodyWalletId }: { custodyWalletId: string }) {
      return state.wallets.get(custodyWalletId) ?? null;
    }
  },
}));
vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@/services/payments/subscriptions/collection", () => ({
  settleOrphanedDirectCollectionSend: async ({ attempt }: { attempt: { id: string } }) => {
    if (attempt.id === "psca_unreadable") throw new Error("rpc down");
    state.settledOrphans.push(attempt.id);
    return attempt;
  },
  touchOrphanedDirectCollectionSend: async (_repo: unknown, attempt: { id: string }) => {
    state.touchedOrphans.push(attempt.id);
    return attempt;
  },
  recoverHeldDirectCollection: async ({ subscription }: { subscription: { id: string } }) =>
    state.heldRecoveries.has(subscription.id) ? { outcome: "collected" } : null,
  directCollectionTransaction: () => async () => {
    throw new Error("the collection is mocked: nothing settles");
  },
  collectDirectSubscription: async (input: {
    subscription: { id: string };
    pullerWallet: { id: string };
  }) => {
    if (state.failing.has(input.subscription.id)) throw new Error("mint unreadable");
    state.calls.push({
      subscriptionId: input.subscription.id,
      principal: currentMoneyPrincipal(),
      walletId: input.pullerWallet.id,
    });
    return { outcome: "collected" };
  },
}));

const { collectDueDirectSubscriptions, recoverDirectCollections } = await import(
  "./collect-direct-subscriptions"
);

const row = (id: string, planId: string) => ({
  id,
  organization_id: "org_test",
  project_id: "prj_test",
  plan_id: planId,
});

describe("collectDueDirectSubscriptions", () => {
  beforeEach(() => {
    state.orphaned = [];
    state.settledOrphans = [];
    state.touchedOrphans = [];
    state.due = [];
    state.recoverable = [];
    state.recoverableQuery = null;
    state.plans = new Map([
      [
        "psp_ok",
        {
          id: "psp_ok",
          puller_custody_wallet_id: "cwlt_collector",
          puller_address: "Owner1",
          owner_address: "Owner1",
        },
      ],
      [
        "psp_moved",
        {
          id: "psp_moved",
          puller_custody_wallet_id: "cwlt_moved",
          puller_address: "Owner1",
          owner_address: "Owner1",
        },
      ],
    ]);
    state.wallets = new Map([
      ["cwlt_collector", { id: "cwlt_collector", publicKey: "Owner1" }],
      ["cwlt_moved", { id: "cwlt_moved", publicKey: "SomeoneElse" }],
    ]);
    state.calls = [];
    state.heldRecoveries = new Set();
    state.failing = new Set();
    state.deferred = [];
  });

  it("defers a due subscription that fails before an attempt, and only a due one", async () => {
    state.recoverable = [row("psub_held", "psp_ok")];
    state.due = [row("psub_broken", "psp_ok"), row("psub_fine", "psp_ok")];
    state.failing = new Set(["psub_held", "psub_broken"]);
    const now = new Date("2026-12-11T10:00:00.000Z");
    const result = await collectDueDirectSubscriptions(env, now);
    expect(result).toMatchObject({ collected: 1, errors: 2 });
    expect(state.deferred).toEqual([
      { subscriptionId: "psub_broken", retryAt: expect.stringMatching(/^2026-12-11T1/) },
    ]);
    expect(new Date(state.deferred[0]?.retryAt ?? "").getTime()).toBeGreaterThan(now.getTime());
  });

  it("collects each due subscription as its own mandate, with its plan's collector", async () => {
    state.due = [row("psub_one", "psp_ok"), row("psub_two", "psp_ok")];
    const result = await collectDueDirectSubscriptions(env, new Date());
    expect(state.calls).toEqual([
      {
        subscriptionId: "psub_one",
        principal: { kind: "subscription_mandate", subscriptionId: "psub_one" },
        walletId: "cwlt_collector",
      },
      {
        subscriptionId: "psub_two",
        principal: { kind: "subscription_mandate", subscriptionId: "psub_two" },
        walletId: "cwlt_collector",
      },
    ]);
    expect(result.collected).toBe(2);
  });

  it("settles saved sends whose subscription ended or moved on, without collecting them", async () => {
    state.orphaned = [{ id: "psca_orphan", subscription_id: "psub_ended" }];
    await collectDueDirectSubscriptions(env, new Date());
    expect(state.settledOrphans).toEqual(["psca_orphan"]);
    expect(state.calls).toEqual([]);
  });

  it("stamps an orphaned send whose read failed, so the queue rotates past it", async () => {
    state.orphaned = [{ id: "psca_unreadable", subscription_id: "psub_ended" }];
    const result = await collectDueDirectSubscriptions(env, new Date());
    expect(state.touchedOrphans).toEqual(["psca_unreadable"]);
    expect(result.errors).toBe(1);
  });

  it("first resolves subscriptions whose due period an attempt still holds", async () => {
    // The due list leaves these out, so without this pass they would never collect again.
    state.recoverable = [row("psub_stuck", "psp_ok")];
    state.due = [row("psub_due", "psp_ok")];
    const now = new Date("2026-12-07T12:00:00.000Z");
    const result = await collectDueDirectSubscriptions(env, now);
    expect(state.calls.map((call) => call.subscriptionId)).toEqual(["psub_stuck", "psub_due"]);
    expect(state.calls[0]).toMatchObject({
      principal: { kind: "subscription_mandate", subscriptionId: "psub_stuck" },
    });
    // Stale once past the custody signing bound and any blockhash: fifteen minutes.
    expect(state.recoverableQuery).toMatchObject({ staleBefore: "2026-12-07T11:45:00.000Z" });
    expect(result.collected).toBe(2);
  });

  it("still resolves a held pull when its collector no longer resolves, signing nothing new", async () => {
    state.recoverable = [row("psub_held", "psp_moved")];
    state.heldRecoveries = new Set(["psub_held"]);
    const result = await collectDueDirectSubscriptions(env, new Date());
    expect(state.calls).toEqual([]);
    expect(result).toMatchObject({ collected: 1, unresolved: 0 });
  });

  it("skips a subscription whose collector no longer resolves to the plan's address", async () => {
    state.due = [row("psub_moved", "psp_moved"), row("psub_missing", "psp_gone")];
    const result = await collectDueDirectSubscriptions(env, new Date());
    expect(state.calls).toEqual([]);
    expect(result.unresolved).toBe(2);
  });

  it("recovers held and orphaned sends without collecting anything due", async () => {
    state.orphaned = [{ id: "psca_orphan", subscription_id: "psub_ended" }];
    state.recoverable = [row("psub_held", "psp_ok"), row("psub_clear", "psp_ok")];
    state.heldRecoveries = new Set(["psub_held"]);
    state.due = [row("psub_due", "psp_ok")];
    const result = await recoverDirectCollections(env, new Date("2026-12-07T12:00:00.000Z"));
    expect(state.settledOrphans).toEqual(["psca_orphan"]);
    // Nothing signs: the due subscription waits for the collect job.
    expect(state.calls).toEqual([]);
    expect(state.recoverableQuery).toMatchObject({ staleBefore: "2026-12-07T11:45:00.000Z" });
    expect(result).toMatchObject({ collected: 1, unresolved: 1, errors: 0 });
  });
});

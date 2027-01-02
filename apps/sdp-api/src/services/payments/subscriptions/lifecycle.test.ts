import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { env } from "@/test/helpers/env";

const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");
const SUBSCRIBER = address("7iQJKBEwzBccKMvyZgnPmXfSPJB5XjN7hE2vgGYX5Kkv");
const MINT = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const NOW_S = 1_800_000_000n;

const chain = vi.hoisted(() => ({
  delegation: null as null | { expiresAtTs: bigint },
  built: [] as string[],
  /** The slot the subscription's authorization landed in, or null when no node has it. */
  authorizationSlot: null as null | bigint,
  /** The slot of the delegation account's latest transaction, or null when it has none. */
  accountSlot: null as null | bigint,
}));

vi.mock("@sdp/rpc/solana", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/solana")>()),
  getSignatureStatuses: async () => [
    chain.authorizationSlot === null ? null : { slot: chain.authorizationSlot },
  ],
  // The delegation account's own latest transaction, which a wallet-made change leaves.
  getSignaturesForAddress: async () =>
    chain.accountSlot === null ? [] : [{ signature: "sig_account", slot: chain.accountSlot }],
}));

vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@solana/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/subscriptions")>();
  return {
    ...actual,
    fetchMaybeSubscriptionDelegation: async () =>
      chain.delegation === null
        ? { exists: false }
        : {
            exists: true,
            data: { ...chain.delegation, header: {}, terms: {}, currentPeriodStartTs: 0n },
          },
  };
});
vi.mock("@/services/payments/recurring-payments/shared", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/payments/recurring-payments/shared")>();
  return {
    ...actual,
    resolvePlanRuntime: async () => ({
      amountBaseUnits: 1n,
      mint: MINT,
      tokenProgram: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    }),
  };
});
vi.mock("./authorization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./authorization")>();
  return {
    ...actual,
    answerLiveBuild: async () => null,
    sponsorFeePayer: async () => OWNER,
    storeBuild: async (input: { subscription: PaymentSubscriptionRow; operation: string }) => {
      chain.built.push(input.operation);
      return { subscription: input.subscription, transaction: { operation: input.operation } };
    },
  };
});

const {
  buildSubscriptionCancel,
  buildSubscriptionResume,
  cancelSubscriptionForMerchant,
  reconcileDirectSubscription,
  statusFromDelegation,
} = await import("./lifecycle");

const plan = {
  id: "psp_test",
  organization_id: "org_test",
  project_id: "prj_test",
  owner_address: OWNER,
  program_plan_id: "7",
  status: "active",
} as unknown as PaymentSubscriptionPlanRow;

const AUTHORIZATION_SIGNATURE =
  "DyXZZCSiBREJ8YZ5cULd7PVdKpbkhHvHJ7otbJmLJajJtRsyq1irMMqKimYeKvRmZ8Sc2qWLhKjYR4ekM8RSzkV";

function subscription(status: PaymentSubscriptionRow["status"]): PaymentSubscriptionRow {
  return {
    id: "psub_test",
    organization_id: "org_test",
    project_id: "prj_test",
    plan_id: "psp_test",
    subscriber_address: SUBSCRIBER,
    status,
    cancel_at: null,
    authorization_signature: AUTHORIZATION_SIGNATURE,
  } as unknown as PaymentSubscriptionRow;
}

let updates: Record<string, unknown>[];
let expired: string[];
let liveBuilds: Partial<Record<string, PaymentSubscriptionPreparedTransactionRow>>;
const repo = {
  updateSubscription: async (input: Record<string, unknown>) => {
    updates.push(input);
    return { ...subscription("active"), status: input.status } as PaymentSubscriptionRow;
  },
  getLivePreparedTransaction: async ({ operation }: { operation: string }) =>
    liveBuilds[operation] ?? null,
  expirePreparedTransaction: async ({ id }: { id: string }) => {
    expired.push(id);
    return null;
  },
  getConfirmedPreparedTransactionSignature: async () => null,
  cancelSubscriptionForMerchant: async (input: Record<string, unknown>) => {
    updates.push(input);
    return { ...subscription("canceled") } as PaymentSubscriptionRow;
  },
} as unknown as PaymentSubscriptionsRepository;

beforeEach(() => {
  chain.delegation = { expiresAtTs: 0n };
  chain.built = [];
  chain.authorizationSlot = 4_200n;
  chain.accountSlot = null;
  updates = [];
  expired = [];
  liveBuilds = {};
  vi.useFakeTimers({ now: Number(NOW_S) * 1000, toFake: ["Date"] });
});

describe("statusFromDelegation", () => {
  const delegation = (expiresAtTs: bigint) => ({ exists: true, data: { expiresAtTs } }) as never;

  it.each([
    ["no delegation", { exists: false } as never, "active", "canceled"],
    ["no cancel", delegation(0n), "active", "active"],
    ["no cancel, paused by SDP", delegation(0n), "paused", "paused"],
    ["a resume", delegation(0n), "canceling", "active"],
    ["a cancel ahead", delegation(NOW_S + 60n), "active", "canceling"],
    ["a cancel that took effect", delegation(NOW_S - 1n), "canceling", "canceled"],
    ["a cancel ahead, paused by SDP", delegation(NOW_S + 60n), "paused", "paused"],
    ["a cancel that took effect, paused by SDP", delegation(NOW_S - 1n), "paused", "canceled"],
    ["no delegation, paused by SDP", { exists: false } as never, "paused", "canceled"],
  ])("maps %s", (_label, account, current, expected) => {
    expect(statusFromDelegation(account, current as never, NOW_S).status).toBe(expected);
  });
});

describe("reconcileDirectSubscription", () => {
  it("returns an authorizing subscription its delegation read leaves unsettled past the timeout", async () => {
    chain.delegation = null;
    const writes: Record<string, unknown>[] = [];
    const awaiting = {
      updateSubscription: async (input: Record<string, unknown>) => {
        writes.push(input);
        return {
          ...subscription("authorizing"),
          status: input.status ?? input.expectedStatus,
        } as PaymentSubscriptionRow;
      },
      getLatestSentPreparedTransaction: async () => ({
        operation: "authorize",
        status: "confirmed",
        submitted_at: new Date(Number(NOW_S) * 1000 - 16 * 60 * 1000).toISOString(),
      }),
    } as unknown as PaymentSubscriptionsRepository;
    const result = await reconcileDirectSubscription({
      repo: awaiting,
      rpc: {} as never,
      subscription: { ...subscription("authorizing"), subscription_pda: SUBSCRIBER },
      plan: { ...plan, period_hours: 720, program_plan_created_at: "1" },
    });
    // The read is stamped, then the timeout returns it; the next read still settles it.
    expect(writes.map((write) => write.status)).toEqual([undefined, "pending_authorization"]);
    expect(result.status).toBe("pending_authorization");
  });

  it("records a cancel made in the subscriber's wallet as canceling, with its end", async () => {
    chain.delegation = { expiresAtTs: NOW_S + 3600n };
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("active"),
      plan,
    });
    expect(updates[0]).toMatchObject({
      status: "canceling",
      cancelAt: new Date(Number(NOW_S + 3600n) * 1000).toISOString(),
      expectedStatus: "active",
    });
  });

  it("keeps a collection pause over a subscriber's cancel, recording when it takes effect", async () => {
    chain.delegation = { expiresAtTs: NOW_S + 3600n };
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("paused"),
      plan,
    });
    expect(updates[0]).toMatchObject({
      status: "paused",
      cancelAt: new Date(Number(NOW_S + 3600n) * 1000).toISOString(),
      expectedStatus: "paused",
    });
  });

  it("ends a lapsed subscription and stops its collections", async () => {
    chain.delegation = { expiresAtTs: NOW_S - 10n };
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("canceling"),
      plan,
    });
    expect(updates[0]).toMatchObject({ status: "canceled", nextCollectionDueAt: null });
  });

  it("stamps the read and keeps the status when no node proves a change is recent", async () => {
    chain.delegation = null;
    chain.authorizationSlot = null;
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("active"),
      plan,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ expectedStatus: "active" });
    expect(updates[0]).not.toHaveProperty("status");
    expect(updates[0]?.lastReconciledAt).toEqual(expect.any(String));
  });

  it("cancels once a node past the lifecycle transactions still has no delegation", async () => {
    chain.delegation = null;
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("active"),
      plan,
    });
    expect(updates[0]).toMatchObject({ status: "canceled", nextCollectionDueAt: null });
  });

  it("records a cancel made from the wallet when SDP holds no signature for the subscription", async () => {
    chain.delegation = { expiresAtTs: NOW_S + 3600n };
    chain.accountSlot = 5_000n;
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: { ...subscription("active"), authorization_signature: null },
      plan,
    });
    expect(updates[0]).toMatchObject({ status: "canceling" });
  });

  it("never reopens a subscription the merchant canceled", async () => {
    await reconcileDirectSubscription({
      repo,
      rpc: {} as never,
      subscription: subscription("canceled"),
      plan,
    });
    expect(updates).toEqual([]);
  });
});

describe("subscriber builds", () => {
  const input = (status: PaymentSubscriptionRow["status"]) => ({
    env,
    repo,
    subscription: subscription(status),
    plan,
    createdBy: null,
    initiatedByKeyId: null,
  });

  it("builds a cancel only for a running subscription not already canceled on chain", async () => {
    await buildSubscriptionCancel(input("active"));
    expect(chain.built).toEqual(["cancel"]);
    await expect(buildSubscriptionCancel(input("canceling"))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    chain.delegation = { expiresAtTs: NOW_S + 60n };
    await expect(buildSubscriptionCancel(input("active"))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("builds a resume only while the cancel is still ahead", async () => {
    chain.delegation = { expiresAtTs: NOW_S + 60n };
    await buildSubscriptionResume(input("canceling"));
    expect(chain.built).toEqual(["resume"]);
    chain.delegation = { expiresAtTs: NOW_S - 1n };
    await expect(buildSubscriptionResume(input("canceling"))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(buildSubscriptionResume(input("active"))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
});

describe("cancelSubscriptionForMerchant", () => {
  // The repository's test covers the statement that ends builds with the subscription.
  it("cancels through the one statement that also expires unsubmitted builds", async () => {
    const canceled = await cancelSubscriptionForMerchant({
      repo,
      subscription: subscription("pending_authorization"),
    });
    expect(canceled.status).toBe("canceled");
    expect(updates[0]).toMatchObject({ expectedStatus: "pending_authorization" });
  });

  it("answers a canceled subscription as it is", async () => {
    await cancelSubscriptionForMerchant({ repo, subscription: subscription("canceled") });
    expect(updates).toEqual([]);
  });
});

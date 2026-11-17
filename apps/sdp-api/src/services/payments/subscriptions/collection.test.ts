import { address } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { AppError } from "@/lib/errors";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import { SigningDeadlineError } from "@/services/custody/signing/signing-timeout";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import { env } from "@/test/helpers/env";

const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");
const SUBSCRIBER = address("7iQJKBEwzBccKMvyZgnPmXfSPJB5XjN7hE2vgGYX5Kkv");
const DESTINATION = address("9wVmMF2GpxZMsJLxCv2xXWjDWVv8HtqTmKqnZxNKkYTz");
const MINT = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const HOUR = 3600n;
const ANCHOR = 1_800_000_000n;

const chain = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  sends: 0,
  sendError: null as null | Error,
}));

vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@/services/solana/signer", () => ({
  createOrgSignerForCustodyWallet: async () => ({ address: OWNER }),
}));
vi.mock("@/services/sponsorship.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/sponsorship.service")>()),
  resolveProjectSponsorshipScope: async () => ({}),
  createSponsorshipFeePayment: () => ({ getFeePayer: async () => OWNER }),
}));
vi.mock("@solana/subscriptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@solana/subscriptions")>()),
  fetchMaybeSubscriptionDelegation: async () =>
    chain.delegation === null ? { exists: false } : { exists: true, data: chain.delegation },
  resolveTransferHookAccounts: async () => [],
  getTransferSubscriptionOverlayInstructionAsync: async () => ({ programAddress: OWNER }),
}));
vi.mock("@/services/payments/recurring-payments/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/payments/recurring-payments/shared")>()),
  resolvePlanRuntime: async () => ({
    amountBaseUnits: 1_000_000n,
    mint: MINT,
    tokenProgram: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  }),
  confirmSubscriptionSignature: async () => {},
  sendCustodySignedSubscriptionInstructions: async (input: {
    submissionStore: { persistSigned(send: { signature: string }): Promise<void> };
  }) => {
    if (chain.sendError) throw chain.sendError;
    chain.sends += 1;
    await input.submissionStore.persistSigned({ signature: `sig_${chain.sends}` });
    return `sig_${chain.sends}`;
  },
}));

const { collectDirectSubscription, currentChainPeriod } = await import("./collection");

const plan = {
  id: "psp_test",
  organization_id: "org_test",
  project_id: "prj_test",
  owner_address: OWNER,
  program_plan_id: "7",
  period_hours: 1,
  status: "active",
  token: MINT,
  amount: "1",
  destination_address: DESTINATION,
  puller_custody_wallet_id: "cwlt_owner",
} as unknown as PaymentSubscriptionPlanRow;
const pullerWallet = {
  id: "cwlt_owner",
  walletId: "wal_owner",
  publicKey: OWNER,
} as unknown as CustodyWallet;

let attempts: Record<string, unknown>[];
let updates: Record<string, unknown>[];
const repo = {
  createCollectionAttempt: async (input: Record<string, unknown>) => {
    attempts.push(input);
    return { id: input.id, ...input };
  },
  updateCollectionAttempt: async (input: Record<string, unknown>) => {
    attempts.push(input);
    return input;
  },
  updateSubscription: async (input: Record<string, unknown>) => {
    updates.push(input);
    return { ...subscription(), ...input } as unknown as PaymentSubscriptionRow;
  },
} as unknown as PaymentSubscriptionsRepository;

function subscription(overrides: Partial<PaymentSubscriptionRow> = {}): PaymentSubscriptionRow {
  return {
    id: "psub_test",
    organization_id: "org_test",
    project_id: "prj_test",
    plan_id: "psp_test",
    subscriber_address: SUBSCRIBER,
    status: "active",
    next_collection_due_at: new Date(Number(ANCHOR) * 1000).toISOString(),
    failed_collection_attempts: 0,
    ...overrides,
  } as unknown as PaymentSubscriptionRow;
}

function delegation(overrides: Record<string, unknown> = {}) {
  return { currentPeriodStartTs: ANCHOR, amountPulledInPeriod: 0n, expiresAtTs: 0n, ...overrides };
}

const collect = (sub = subscription(), admitStart = async () => {}) =>
  collectDirectSubscription({
    env,
    repo,
    subscription: sub,
    plan,
    pullerWallet,
    trigger: "automated",
    initiatedByKeyId: null,
    idempotencyKey: null,
    admitStart,
  });

function at(seconds: bigint) {
  vi.useFakeTimers({ now: Number(seconds) * 1000, toFake: ["Date"] });
}

beforeEach(() => {
  chain.delegation = delegation();
  chain.sends = 0;
  chain.sendError = null;
  attempts = [];
  updates = [];
  at(ANCHOR + 60n);
});

describe("currentChainPeriod", () => {
  it("runs periods back to back from the anchor, so a skipped one is gone", () => {
    expect(
      currentChainPeriod({
        periodStartTs: ANCHOR,
        periodHours: 1,
        nowSeconds: ANCHOR + 3n * HOUR + 5n,
      })
    ).toEqual({ startTs: ANCHOR + 3n * HOUR, endTs: ANCHOR + 4n * HOUR, isAnchorPeriod: false });
    expect(
      currentChainPeriod({ periodStartTs: ANCHOR, periodHours: 1, nowSeconds: ANCHOR + 5n })
    ).toMatchObject({ startTs: ANCHOR, isAnchorPeriod: true });
  });
});

describe("collectDirectSubscription", () => {
  it("pulls one period, saving the signature first, and moves the due time to the next", async () => {
    const result = await collect();
    expect(result.outcome).toBe("collected");
    expect(chain.sends).toBe(1);
    expect(attempts.map((row) => row.status ?? (row.signature ? "signed" : "?"))).toEqual([
      "processing",
      "signed",
      "confirmed",
    ]);
    expect(updates.at(-1)).toMatchObject({
      currentPeriodStartAt: new Date(Number(ANCHOR) * 1000).toISOString(),
      nextCollectionDueAt: new Date(Number(ANCHOR + HOUR) * 1000).toISOString(),
      failedCollectionAttempts: 0,
    });
  });

  it("collects only the current period after skipped ones, never catching up", async () => {
    at(ANCHOR + 3n * HOUR + 30n);
    await collect();
    expect(chain.sends).toBe(1);
    expect(attempts[0]).toMatchObject({
      dueAt: new Date(Number(ANCHOR + 3n * HOUR) * 1000).toISOString(),
    });
  });

  it("sends nothing when the chain shows this period already pulled", async () => {
    chain.delegation = delegation({ amountPulledInPeriod: 1_000_000n });
    const result = await collect();
    expect(result.outcome).toBe("already_collected");
    expect(chain.sends).toBe(0);
    expect(attempts).toEqual([]);
  });

  it("collects a canceling subscription until its cancel takes effect, then stops", async () => {
    chain.delegation = delegation({ expiresAtTs: ANCHOR + HOUR });
    expect((await collect(subscription({ status: "canceling" }))).outcome).toBe("collected");
    at(ANCHOR + HOUR + 10n);
    chain.sends = 0;
    expect((await collect(subscription({ status: "canceling" }))).outcome).toBe("ended");
    expect(chain.sends).toBe(0);
  });

  it("skips a period money admission refuses, without signing", async () => {
    const result = await collect(subscription(), async () => {
      throw new MoneyMovementRefusedError("organization_inactive");
    });
    expect(result.outcome).toBe("skipped");
    expect(chain.sends).toBe(0);
    expect(attempts.at(-1)).toMatchObject({ status: "skipped" });
  });

  it("pauses after the fifth failed period, and at once on a custody policy refusal", async () => {
    chain.sendError = new AppError("TRANSACTION_FAILED", "failed");
    await collect(subscription({ failed_collection_attempts: 4 }));
    expect(updates.at(-1)).toMatchObject({
      failedCollectionAttempts: 5,
      status: "paused",
      pausedReason: "failed_attempts",
    });
    chain.sendError = new AppError("CUSTODY_POLICY_REFUSED", "refused");
    await collect(subscription({ failed_collection_attempts: 0 }));
    expect(updates.at(-1)).toMatchObject({
      status: "paused",
      pausedReason: "custody_policy_refused",
    });
    chain.sendError = new AppError("TRANSACTION_FAILED", "failed");
    await collect(subscription({ failed_collection_attempts: 1 }));
    expect(updates.at(-1)).toMatchObject({ failedCollectionAttempts: 2 });
    expect(updates.at(-1)).not.toHaveProperty("status");
  });

  it("pauses with custody_approval_required when the puller's signing keeps timing out", async () => {
    chain.sendError = new SigningDeadlineError("Custody signing timed out after 75000ms");
    await collect(subscription({ failed_collection_attempts: 1 }));
    expect(updates.at(-1)).toMatchObject({ failedCollectionAttempts: 2 });
    expect(updates.at(-1)).not.toHaveProperty("status");
    expect(attempts.at(-1)).toMatchObject({
      status: "failed",
      error: "The puller's custody provider did not sign in time",
    });
    await collect(subscription({ failed_collection_attempts: 4 }));
    expect(updates.at(-1)).toMatchObject({
      failedCollectionAttempts: 5,
      status: "paused",
      pausedReason: "custody_approval_required",
    });
  });

  it("refuses a wallet that is not the plan's collector", async () => {
    await expect(
      collectDirectSubscription({
        env,
        repo,
        subscription: subscription(),
        plan,
        pullerWallet: { ...pullerWallet, id: "cwlt_other" } as CustodyWallet,
        trigger: "manual",
        initiatedByKeyId: null,
        idempotencyKey: null,
        admitStart: async () => {},
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

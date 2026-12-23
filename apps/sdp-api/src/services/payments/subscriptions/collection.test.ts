import * as solanaRpc from "@sdp/rpc/solana";
import {
  isDirectSubscriptionCollectible,
  isPaymentSubscriptionCollectionAttemptTransition,
} from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address, createNoopSigner, getBase58Decoder } from "@solana/kit";
import {
  findEventAuthorityPda,
  findSubscriptionDelegationPda,
  SUBSCRIPTIONS_PROGRAM_ADDRESS,
} from "@solana/subscriptions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
} from "@/db/repositories/payment-subscriptions.repository";
import { AppError } from "@/lib/errors";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import { SigningDeadlineError } from "@/services/custody/signing/signing-timeout";
import {
  derivePlanAddresses,
  type SavedSendOutcome,
} from "@/services/payments/recurring-payments/shared";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import { env } from "@/test/helpers/env";
import { getSubscriptionTransferEventEncoder } from "./charged-period";
import type { DirectCollectionRepository, DirectCollectionTransaction } from "./collection";

const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");
const SUBSCRIBER = address("7iQJKBEwzBccKMvyZgnPmXfSPJB5XjN7hE2vgGYX5Kkv");
const DESTINATION = address("9wVmMF2GpxZMsJLxCv2xXWjDWVv8HtqTmKqnZxNKkYTz");
const MINT = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const HOUR = 3600n;
const ANCHOR = 1_800_000_000n;
/** A well-formed signature (base58 of 64 bytes), as a send saved it. */
const SIGNATURE =
  "DyXZZCSiBREJ8YZ5cULd7PVdKpbkhHvHJ7otbJmLJajJtRsyq1irMMqKimYeKvRmZ8Sc2qWLhKjYR4ekM8RSzkV";

const chain = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  sends: 0,
  /** Thrown before the send saves its signature: nothing left. */
  errorBeforeSave: null as null | Error,
  /** Thrown after the send saved its signature, without clearing it: the outcome is unknown. */
  errorAfterSave: null as null | Error,
  /** Thrown after the send cleared its saved signature: a definite refusal. */
  refusal: null as null | Error,
  confirmError: null as null | Error,
  savedSend: "succeeded" as SavedSendOutcome,
  /** When the pull executed on chain, in seconds; null lands it at the current time. */
  landedAt: null as null | bigint,
  /** What a read of the confirmed transaction answers: its transfer event, or less. */
  transaction: "event" as "event" | "unreadable" | "no_event",
}));

vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@/services/sponsorship.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/sponsorship.service")>()),
  resolveProjectSponsorshipScope: async () => ({}),
  resolveSponsoredFeePayer: async () => OWNER,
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
  confirmSubscriptionSignature: async () => {
    if (chain.confirmError) throw chain.confirmError;
  },
  readSavedSend: async () => chain.savedSend,
  sendCustodySignedSubscriptionInstructions: async (input: {
    submissionStore: {
      persistSigned(send: {
        signature: string;
        signedTransaction: string;
        lastValidBlockHeight: string;
      }): Promise<void>;
      clearSigned(signature: string): Promise<void>;
    };
  }) => {
    if (chain.errorBeforeSave) throw chain.errorBeforeSave;
    chain.sends += 1;
    const signature = `sig_${chain.sends}`;
    await input.submissionStore.persistSigned({
      signature,
      signedTransaction: "AA==",
      lastValidBlockHeight: "150",
    });
    if (chain.refusal) {
      await input.submissionStore.clearSigned(signature);
      throw chain.refusal;
    }
    if (chain.errorAfterSave) throw chain.errorAfterSave;
    return signature;
  },
}));

const { collectDirectSubscription, currentChainPeriod, settleOrphanedDirectCollectionSend } =
  await import("./collection");
const { CustodyRuntimeTargets } = await import("@/services/custody/signing/custody-runtime-target");

const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

const plan: PaymentSubscriptionPlanRow = {
  id: "psp_test",
  organization_id: "org_test",
  project_id: "prj_test",
  owner_wallet_id: "wal_owner",
  owner_address: OWNER,
  token: MINT,
  amount: "1",
  period_hours: 1,
  program_plan_id: "7",
  plan_pda: null,
  destination_address: DESTINATION,
  puller_wallet_id: null,
  puller_address: null,
  metadata_uri: null,
  status: "active",
  destination_counterparty_account_id: null,
  destination_wallet_id: null,
  program_plan_created_at: "1770000000",
  activation_signature: null,
  activation_last_valid_block_height: null,
  activation_claimed_at: null,
  activated_at: iso(ANCHOR),
  puller_custody_wallet_id: "cwlt_owner",
  created_by: null,
  created_at: iso(ANCHOR),
  updated_at: iso(ANCHOR),
};
const pullerWallet: CustodyWallet = {
  id: "cwlt_owner",
  walletId: "wal_owner",
  publicKey: OWNER,
  label: null,
  purpose: null,
  status: "active",
  createdAt: iso(ANCHOR),
};

function subscription(overrides: Partial<PaymentSubscriptionRow> = {}): PaymentSubscriptionRow {
  return {
    id: "psub_test",
    organization_id: "org_test",
    project_id: "prj_test",
    plan_id: "psp_test",
    counterparty_id: "cp_test",
    subscriber_address: SUBSCRIBER,
    subscriber_token_account: null,
    subscription_pda: null,
    subscription_authority_address: null,
    authorization_signature: null,
    status: "active",
    current_period_start_at: iso(ANCHOR),
    next_collection_due_at: iso(ANCHOR),
    cancel_at: null,
    canceled_at: null,
    paused_reason: null,
    failed_collection_attempts: 0,
    last_reconciled_at: null,
    created_by: null,
    created_at: iso(ANCHOR),
    updated_at: iso(ANCHOR),
    ...overrides,
  };
}

function heldAttempt(
  overrides: Partial<PaymentSubscriptionCollectionAttemptRow> = {}
): PaymentSubscriptionCollectionAttemptRow {
  return {
    id: "psca_held",
    organization_id: "org_test",
    project_id: "prj_test",
    subscription_id: "psub_test",
    transfer_id: null,
    token: MINT,
    amount: "1",
    due_at: iso(ANCHOR),
    attempted_at: iso(ANCHOR),
    status: "processing",
    signature: null,
    last_valid_block_height: null,
    error: null,
    metadata: { source: "automated", direct: true, initiatedByKeyId: null },
    created_at: iso(ANCHOR),
    updated_at: iso(ANCHOR),
    ...overrides,
  };
}

/** The database the fake repository reads and writes; a transaction commits a staged copy. */
interface Store {
  subscription: PaymentSubscriptionRow;
  attempts: PaymentSubscriptionCollectionAttemptRow[];
  /** Every status an attempt was written with, in order. */
  statusWrites?: string[];
  /** Whether the plan is still `active` when the send is saved. */
  planActive?: boolean;
  /** The Idempotency-Key each attempt carries, by attempt id. */
  keys?: Record<string, string>;
  /** Whether the plan's destination is live; a list answers one read each, keeping its last. */
  destinationLive?: boolean | boolean[];
}
let store: Store;

function fakeRepo(state: () => Store): DirectCollectionRepository {
  return {
    async getCollectionAttemptByDue({ subscriptionId, dueAt, statuses }) {
      const found = state()
        .attempts.filter(
          (row) =>
            row.subscription_id === subscriptionId &&
            row.due_at === dueAt &&
            (statuses === undefined || statuses.some((status) => status === row.status))
        )
        .at(-1);
      return found === undefined ? null : { ...found };
    },
    async createCollectionAttempt(input) {
      const row: PaymentSubscriptionCollectionAttemptRow = {
        id: input.id,
        organization_id: input.organizationId,
        project_id: input.projectId,
        subscription_id: input.subscriptionId,
        transfer_id: input.transferId,
        token: input.token,
        amount: input.amount,
        due_at: input.dueAt,
        attempted_at: input.attemptedAt,
        status: input.status,
        signature: input.signature,
        last_valid_block_height: null,
        error: input.error,
        metadata: input.metadata,
        created_at: input.createdAt,
        updated_at: input.updatedAt,
      };
      const current = state();
      current.attempts.push(row);
      current.statusWrites = [...(current.statusWrites ?? []), row.status];
      if (input.idempotencyKey) {
        current.keys = { ...current.keys, [row.id]: input.idempotencyKey };
      }
      return { ...row };
    },
    async updateCollectionAttempt(input) {
      const row = state().attempts.find((candidate) => candidate.id === input.attemptId);
      if (row === undefined) return null;
      if (input.expectedStatus !== undefined && row.status !== input.expectedStatus) return null;
      if (
        input.status !== undefined &&
        input.status !== row.status &&
        !isPaymentSubscriptionCollectionAttemptTransition(row.status, input.status)
      ) {
        return null;
      }
      const periodHeld = state().attempts.some(
        (other) =>
          other.id !== row.id &&
          other.subscription_id === row.subscription_id &&
          other.due_at === input.dueAt &&
          ["pending", "processing", "sent", "confirmed"].includes(other.status)
      );
      if (input.dueAt !== undefined && input.dueAt !== row.due_at && periodHeld) return null;
      if (input.dueAt !== undefined) row.due_at = input.dueAt;
      if (input.status !== undefined) {
        row.status = input.status;
        state().statusWrites = [...(state().statusWrites ?? []), input.status];
      }
      if (input.signature !== undefined) row.signature = input.signature;
      if (input.lastValidBlockHeight !== undefined) {
        row.last_valid_block_height = input.lastValidBlockHeight;
      }
      if (input.error !== undefined) row.error = input.error;
      row.updated_at = input.updatedAt;
      return { ...row };
    },
    async adoptCollectionAttemptIdempotencyKey({ attemptId, idempotencyKey }) {
      const current = state();
      const keys = current.keys ?? {};
      const owner = keys[attemptId];
      if (owner !== undefined && owner !== idempotencyKey) return false;
      current.keys = { ...keys, [attemptId]: idempotencyKey };
      return true;
    },
    async isDirectPlanDestinationLive() {
      const current = state();
      const live = current.destinationLive ?? true;
      if (typeof live === "boolean") return live;
      const [next = true, ...rest] = live;
      current.destinationLive = rest.length > 0 ? rest : next;
      return next;
    },
    async recordDirectCollectionSend(input) {
      const current = state();
      const row = current.attempts.find((candidate) => candidate.id === input.attemptId);
      if (
        row === undefined ||
        row.subscription_id !== input.subscriptionId ||
        row.status !== "processing" ||
        !isDirectSubscriptionCollectible(current.subscription.status) ||
        current.planActive === false ||
        !(await this.isDirectPlanDestinationLive({
          planId: "psp_test",
          organizationId: "org_test",
          projectId: "prj_test",
        }))
      ) {
        return null;
      }
      row.status = "sent";
      current.statusWrites = [...(current.statusWrites ?? []), "sent"];
      row.signature = input.signature;
      row.last_valid_block_height = input.lastValidBlockHeight;
      row.updated_at = input.updatedAt;
      return { ...row };
    },
    async updateSubscription(input) {
      const row = state().subscription;
      if (
        input.expectedNextCollectionDueAt !== undefined &&
        row.next_collection_due_at !== input.expectedNextCollectionDueAt
      ) {
        return null;
      }
      if (input.expectedStatus !== undefined && row.status !== input.expectedStatus) return null;
      if (input.status !== undefined) row.status = input.status;
      if (input.currentPeriodStartAt !== undefined) {
        row.current_period_start_at = input.currentPeriodStartAt;
      }
      if (input.nextCollectionDueAt !== undefined) {
        row.next_collection_due_at = input.nextCollectionDueAt;
      }
      if (input.failedCollectionAttempts !== undefined) {
        row.failed_collection_attempts = input.failedCollectionAttempts;
      }
      if (input.pausedReason !== undefined) row.paused_reason = input.pausedReason;
      row.updated_at = input.updatedAt;
      return { ...row };
    },
  };
}

const repo = fakeRepo(() => store);
/** Commits the staged copy only when the work succeeds, as a rolled-back transaction would not. */
const inTransaction: DirectCollectionTransaction = async (work) => {
  const staged = structuredClone(store);
  const result = await work(fakeRepo(() => staged));
  store = staged;
  return result;
};

const [EVENT_AUTHORITY] = await findEventAuthorityPda();
const [SUBSCRIPTION_PDA] = await findSubscriptionDelegationPda({
  planPda: (await derivePlanAddresses(plan)).planPda,
  subscriber: SUBSCRIBER,
});

/**
 * The confirmed pull's transaction as the RPC serves it: the program charges the period it
 * executes in, which `chain.landedAt` moves past the one the pull was built for.
 */
const getTransaction = vi.spyOn(solanaRpc, "getTransaction").mockImplementation(async () => {
  if (chain.transaction === "unreadable") return null;
  const landed = chain.landedAt ?? BigInt(Math.floor(Date.now() / 1000));
  const period = currentChainPeriod({
    periodStartTs: ANCHOR,
    periodHours: plan.period_hours,
    nowSeconds: landed,
  });
  const event = getSubscriptionTransferEventEncoder().encode({
    subscription: SUBSCRIPTION_PDA,
    plan: (await derivePlanAddresses(plan)).planPda,
    delegator: SUBSCRIBER,
    mint: MINT,
    amount: 1_000_000n,
    periodStartTs: period.startTs,
    periodEndTs: period.endTs,
    amountPulledInPeriod: 1_000_000n,
    receiver: DESTINATION,
    receiverTokenAccount: DESTINATION,
    puller: OWNER,
  });
  const instructions =
    chain.transaction === "no_event"
      ? []
      : [
          {
            programId: SUBSCRIPTIONS_PROGRAM_ADDRESS,
            accounts: [EVENT_AUTHORITY],
            data: getBase58Decoder().decode(event),
            parsedType: null,
            info: null,
          },
        ];
  return {
    slot: 1n,
    blockTime: null,
    accountKeys: [],
    executionResultKnown: true,
    err: null,
    fee: 5000n,
    preBalances: [],
    postBalances: [],
    tokenBalancesKnown: false,
    preTokenBalances: [],
    postTokenBalances: [],
    instructions,
  } as unknown as Awaited<ReturnType<typeof solanaRpc.getTransaction>>;
});

/** Collects `sub` as this run read it; the store holds what the database does. */
function collect(
  sub = subscription(),
  admitStart = async () => {},
  idempotencyKey: string | null = null
) {
  return collectDirectSubscription({
    env,
    repo,
    inTransaction,
    subscription: sub,
    plan,
    pullerWallet,
    trigger: "automated",
    initiatedByKeyId: null,
    idempotencyKey,
    admitStart,
  });
}

/** Seeds the store's subscription, then collects it as read. */
function collectSeeded(overrides: Partial<PaymentSubscriptionRow> = {}) {
  store.subscription = subscription(overrides);
  return collect(store.subscription);
}

function delegation(overrides: Record<string, unknown> = {}) {
  return { currentPeriodStartTs: ANCHOR, amountPulledInPeriod: 0n, expiresAtTs: 0n, ...overrides };
}

function at(seconds: bigint) {
  vi.useFakeTimers({ now: Number(seconds) * 1000, toFake: ["Date"] });
}

beforeEach(() => {
  // The collector's custody signer; the waist's own checks have their tests.
  vi.spyOn(CustodyRuntimeTargets.prototype, "signer").mockResolvedValue(createNoopSigner(OWNER));
  chain.delegation = delegation();
  chain.sends = 0;
  chain.errorBeforeSave = null;
  chain.errorAfterSave = null;
  chain.refusal = null;
  chain.confirmError = null;
  chain.savedSend = "succeeded";
  chain.landedAt = null;
  chain.transaction = "event";
  store = { subscription: subscription(), attempts: [] };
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
  it("pulls one period, saving the signature and its expiry first, and moves the due time on", async () => {
    const result = await collectSeeded();
    expect(result.outcome).toBe("collected");
    expect(chain.sends).toBe(1);
    expect(store.attempts).toEqual([
      expect.objectContaining({
        status: "confirmed",
        signature: "sig_1",
        last_valid_block_height: "150",
      }),
    ]);
    expect(store.subscription).toMatchObject({
      current_period_start_at: iso(ANCHOR),
      next_collection_due_at: iso(ANCHOR + HOUR),
      failed_collection_attempts: 0,
    });
  });

  it("settles a pull built for one period that landed in the next on the period the chain charged", async () => {
    at(ANCHOR + HOUR - 1n);
    chain.landedAt = ANCHOR + HOUR + 2n;
    const result = await collectSeeded();
    expect(result.outcome).toBe("collected");
    expect(result.attempt).toMatchObject({ status: "confirmed", due_at: iso(ANCHOR + HOUR) });
    expect(store.attempts).toEqual([
      expect.objectContaining({ status: "confirmed", due_at: iso(ANCHOR + HOUR) }),
    ]);
    expect(store.subscription).toMatchObject({
      current_period_start_at: iso(ANCHOR + HOUR),
      next_collection_due_at: iso(ANCHOR + 2n * HOUR),
    });
    expect(getTransaction).toHaveBeenCalledWith(expect.anything(), "sig_1", "confirmed");
  });

  it.each(["unreadable", "no_event"] as const)(
    "leaves a confirmed pull whose transaction is %s open, guessing no period",
    async (transaction) => {
      chain.transaction = transaction;
      await expect(collectSeeded()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([
        expect.objectContaining({ status: "sent", signature: "sig_1", due_at: iso(ANCHOR) }),
      ]);
      expect(store.subscription).toMatchObject({
        next_collection_due_at: iso(ANCHOR),
        failed_collection_attempts: 0,
      });
    }
  );

  it("collects only the current period after skipped ones, never catching up", async () => {
    at(ANCHOR + 3n * HOUR + 30n);
    await collectSeeded();
    expect(chain.sends).toBe(1);
    expect(store.attempts[0]).toMatchObject({ due_at: iso(ANCHOR + 3n * HOUR) });
  });

  it("sends nothing when the chain shows this period already pulled", async () => {
    chain.delegation = delegation({ amountPulledInPeriod: 1_000_000n });
    const result = await collectSeeded();
    expect(result.outcome).toBe("already_collected");
    expect(chain.sends).toBe(0);
    expect(store.attempts).toEqual([]);
    expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR + HOUR));
  });

  it("records a keyed collect's already-pulled period with its key, so a retry answers the same", async () => {
    chain.delegation = delegation({ amountPulledInPeriod: 1_000_000n });
    const result = await collect(store.subscription, async () => {}, "collect-key");
    expect(result.outcome).toBe("already_collected");
    expect(chain.sends).toBe(0);
    expect(store.attempts).toEqual([
      expect.objectContaining({
        status: "skipped",
        metadata: expect.objectContaining({ alreadyCollected: true }),
      }),
    ]);
    expect(Object.values(store.keys ?? {})).toEqual(["collect-key"]);
    expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR + HOUR));
  });

  it("collects a canceling subscription until its cancel takes effect, then stops", async () => {
    chain.delegation = delegation({ expiresAtTs: ANCHOR + HOUR });
    expect((await collectSeeded({ status: "canceling" })).outcome).toBe("collected");
    at(ANCHOR + HOUR + 10n);
    chain.sends = 0;
    expect((await collect({ ...store.subscription, status: "canceling" })).outcome).toBe("ended");
    expect(chain.sends).toBe(0);
  });

  it("saves no send when the plan was archived while the collector signed", async () => {
    store.planActive = false;
    // Nothing was sent, so the attempt fails as a send that never left.
    expect((await collectSeeded()).outcome).toBe("failed");
    expect(store.attempts[0]).toMatchObject({ status: "failed", signature: null });
  });

  it("pauses, without signing or writing an attempt, while the plan's destination is not live", async () => {
    store.destinationLive = false;
    await expect(collectSeeded()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(chain.sends).toBe(0);
    expect(store.attempts).toEqual([]);
    expect(store.subscription).toMatchObject({
      status: "paused",
      paused_reason: "destination_unavailable",
    });
  });

  it("saves no send when the destination was archived while the collector signed", async () => {
    store.destinationLive = [true, false];
    expect((await collectSeeded()).outcome).toBe("failed");
    expect(store.attempts[0]).toMatchObject({ status: "failed", signature: null });
  });

  it("refuses a wallet that is not the plan's collector", async () => {
    await expect(
      collectDirectSubscription({
        env,
        repo,
        inTransaction,
        subscription: subscription(),
        plan,
        pullerWallet: { ...pullerWallet, id: "cwlt_other" },
        trigger: "manual",
        initiatedByKeyId: null,
        idempotencyKey: null,
        admitStart: async () => {},
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  describe("a refused period", () => {
    const refuse = async () => {
      throw new MoneyMovementRefusedError("organization_inactive");
    };

    it("is skipped, with the due time moved on in the same write, without signing", async () => {
      const result = await collect(store.subscription, refuse);
      expect(result.outcome).toBe("skipped");
      expect(chain.sends).toBe(0);
      expect(store.attempts).toEqual([expect.objectContaining({ status: "skipped" })]);
      expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR + HOUR));
      expect(result.attempt).toMatchObject({ status: "skipped" });
    });

    it("leaves the attempt as it was when the due time changed underneath it", async () => {
      // Another writer moved the due time on after this run read the subscription.
      const read = store.subscription;
      store.subscription = { ...read, next_collection_due_at: iso(ANCHOR + HOUR) };
      await expect(collect(read, refuse)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([expect.objectContaining({ status: "processing" })]);
      expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR + HOUR));
    });
  });

  describe("failed periods", () => {
    it("pauses after the fifth failed period, and at once on a custody policy refusal", async () => {
      chain.errorBeforeSave = new AppError("TRANSACTION_FAILED", "failed");
      await collectSeeded({ failed_collection_attempts: 4 });
      expect(store.subscription).toMatchObject({
        failed_collection_attempts: 5,
        status: "paused",
        paused_reason: "failed_attempts",
      });
      chain.errorBeforeSave = new AppError("CUSTODY_POLICY_REFUSED", "refused");
      store.attempts = [];
      await collectSeeded();
      expect(store.subscription).toMatchObject({
        status: "paused",
        paused_reason: "custody_policy_refused",
      });
      chain.errorBeforeSave = new AppError("TRANSACTION_FAILED", "failed");
      store.attempts = [];
      await collectSeeded({ failed_collection_attempts: 1 });
      expect(store.subscription).toMatchObject({ failed_collection_attempts: 2, status: "active" });
    });

    it("keeps counting failures across periods, so a short plan still pauses", async () => {
      // The last failure was an earlier period's; this one is the fifth in a row.
      chain.errorBeforeSave = new AppError("TRANSACTION_FAILED", "failed");
      at(ANCHOR + 2n * HOUR + 30n);
      await collectSeeded({ failed_collection_attempts: 4, current_period_start_at: iso(ANCHOR) });
      expect(store.subscription).toMatchObject({
        failed_collection_attempts: 5,
        status: "paused",
        paused_reason: "failed_attempts",
      });
    });

    it("pauses with custody_approval_required when the puller's signing keeps timing out", async () => {
      chain.errorBeforeSave = new SigningDeadlineError("Custody signing timed out after 75000ms");
      await collectSeeded({ failed_collection_attempts: 1 });
      expect(store.subscription).toMatchObject({ failed_collection_attempts: 2, status: "active" });
      expect(store.attempts.at(-1)).toMatchObject({
        status: "failed",
        error: "The puller's custody provider did not sign in time",
      });
      store.attempts = [];
      await collectSeeded({ failed_collection_attempts: 4 });
      expect(store.subscription).toMatchObject({
        failed_collection_attempts: 5,
        status: "paused",
        paused_reason: "custody_approval_required",
      });
    });

    it("counts a pull the chain failed, and a send preflight refused", async () => {
      chain.confirmError = new AppError("TRANSACTION_FAILED", "The collection failed on chain");
      expect((await collectSeeded()).outcome).toBe("failed");
      expect(store.subscription.failed_collection_attempts).toBe(1);
      chain.confirmError = null;
      chain.refusal = new AppError("TRANSACTION_FAILED", "preflight refused");
      store.attempts = [];
      store.statusWrites = [];
      expect((await collectSeeded()).outcome).toBe("failed");
      // The refused send was cleared back to `processing` before the period failed.
      expect(store.statusWrites).toEqual(["processing", "sent", "processing", "failed"]);
      expect(store.attempts).toEqual([
        expect.objectContaining({ status: "failed", signature: null }),
      ]);
    });

    it("leaves a send whose confirmation timed out open, counting nothing", async () => {
      chain.confirmError = new Error("confirmation timed out");
      await expect(collectSeeded()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts[0]).toMatchObject({ status: "sent", signature: "sig_1" });
      expect(store.subscription.failed_collection_attempts).toBe(0);
    });

    it("leaves an unanswered broadcast open, counting nothing", async () => {
      chain.errorAfterSave = new Error("socket hang up");
      await expect(collectSeeded()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([
        expect.objectContaining({ status: "sent", signature: "sig_1" }),
      ]);
      expect(store.subscription.failed_collection_attempts).toBe(0);
    });
  });

  describe("the due period", () => {
    it("points the due time at the attempted period after an unpause mid-period, keeping its count", async () => {
      // The unpause made it due at once, mid-period; the period's failures were reset then.
      chain.errorBeforeSave = new AppError("TRANSACTION_FAILED", "failed");
      await collectSeeded({
        next_collection_due_at: iso(ANCHOR + 30n),
        failed_collection_attempts: 2,
      });
      expect(store.attempts[0]).toMatchObject({ due_at: iso(ANCHOR), status: "failed" });
      // The failed attempt and the due time agree, so the due list's retry backoff applies.
      expect(store.subscription).toMatchObject({
        next_collection_due_at: iso(ANCHOR),
        current_period_start_at: iso(ANCHOR),
        failed_collection_attempts: 3,
      });
    });

    it("is left alone while its run may still be working", async () => {
      store.attempts = [heldAttempt({ updated_at: iso(ANCHOR) })];
      await expect(collect()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([expect.objectContaining({ status: "processing" })]);
      expect(chain.sends).toBe(0);
    });
  });

  describe("an attempt holding the due period", () => {
    const stale = iso(ANCHOR - HOUR);

    it("drops a stale failure when a collection has moved the due time on since it read", async () => {
      store.attempts = [heldAttempt({ updated_at: stale })];
      const read = subscription();
      // Another run collected meanwhile: the due time moved on and the count was reset.
      store.subscription = subscription({ next_collection_due_at: iso(ANCHOR + HOUR) });
      await expect(collect(read)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([expect.objectContaining({ status: "processing" })]);
      expect(store.subscription.failed_collection_attempts).toBe(0);
    });

    it("fails a stale processing one as never sent, whatever its signature column holds", async () => {
      // The status decides: an attempt that never moved to `sent` sent nothing.
      chain.savedSend = "succeeded";
      store.attempts = [heldAttempt({ updated_at: stale, signature: SIGNATURE })];
      const result = await collect();
      expect(result.outcome).toBe("failed");
      expect(chain.sends).toBe(0);
      expect(store.attempts).toEqual([
        expect.objectContaining({
          status: "failed",
          error: "The collection was interrupted before it was sent",
        }),
      ]);
    });

    it("fails a stale sent one the chain shows failed, and counts it", async () => {
      chain.savedSend = "failed";
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      const result = await collect();
      expect(result.outcome).toBe("failed");
      expect(chain.sends).toBe(0);
      expect(store.attempts).toEqual([expect.objectContaining({ status: "failed" })]);
      expect(store.subscription.failed_collection_attempts).toBe(1);
    });

    it("fails a stale one that was never sent, and counts it", async () => {
      store.attempts = [heldAttempt({ updated_at: stale })];
      const result = await collect();
      expect(result.outcome).toBe("failed");
      expect(chain.sends).toBe(0);
      expect(store.attempts).toEqual([expect.objectContaining({ status: "failed" })]);
      expect(store.subscription.failed_collection_attempts).toBe(1);
    });

    it("confirms a stale send that landed and moves the due time on, without sending again", async () => {
      store.subscription = subscription({ failed_collection_attempts: 2 });
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      chain.savedSend = "succeeded";
      const result = await collect(store.subscription);
      expect(result.outcome).toBe("collected");
      expect(chain.sends).toBe(0);
      expect(store.attempts).toEqual([expect.objectContaining({ status: "confirmed" })]);
      expect(store.subscription).toMatchObject({
        next_collection_due_at: iso(ANCHOR + HOUR),
        failed_collection_attempts: 0,
      });
    });

    it("confirms a stale send that landed in the next period on that period", async () => {
      at(ANCHOR + HOUR + 60n);
      chain.landedAt = ANCHOR + HOUR + 1n;
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      const result = await collect(store.subscription);
      expect(result.outcome).toBe("collected");
      expect(chain.sends).toBe(0);
      expect(result.attempt).toMatchObject({ status: "confirmed", due_at: iso(ANCHOR + HOUR) });
      expect(store.subscription).toMatchObject({
        current_period_start_at: iso(ANCHOR + HOUR),
        next_collection_due_at: iso(ANCHOR + 2n * HOUR),
      });
    });

    it("keeps a stale send that landed open while its charged period is unreadable", async () => {
      chain.transaction = "no_event";
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      await expect(collect()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([
        expect.objectContaining({ status: "sent", due_at: iso(ANCHOR) }),
      ]);
      expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR));
      // Stamped, so the recovery queue rotates past it.
      expect(store.attempts[0]?.updated_at).not.toBe(stale);
    });

    it("refuses to settle a send on a period another attempt holds, leaving both as they were", async () => {
      at(ANCHOR + HOUR + 60n);
      chain.landedAt = ANCHOR + HOUR + 1n;
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
        heldAttempt({ id: "psca_next", status: "confirmed", due_at: iso(ANCHOR + HOUR) }),
      ];
      await expect(collect()).rejects.toMatchObject({
        code: "CONFLICT",
        message: "The collection landed in a period another collection attempt holds",
      });
      expect(store.attempts).toEqual([
        expect.objectContaining({ id: "psca_held", status: "sent", due_at: iso(ANCHOR) }),
        expect.objectContaining({ id: "psca_next", status: "confirmed" }),
      ]);
      expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR));
    });

    it.each([
      ["failed", "The collection failed on chain"],
      ["expired", "The collection expired without landing on chain"],
    ] as const)("records a stale send that %s as a failed period", async (outcome, error) => {
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      chain.savedSend = outcome;
      expect((await collect()).outcome).toBe("failed");
      expect(store.attempts).toEqual([expect.objectContaining({ status: "failed", error })]);
      expect(store.subscription.failed_collection_attempts).toBe(1);
    });

    it("keeps a stale send that may still land open", async () => {
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      chain.savedSend = "pending";
      await expect(collect()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(store.attempts).toEqual([expect.objectContaining({ status: "sent" })]);
      expect(store.subscription.failed_collection_attempts).toBe(0);
      // Stamped, so the recovery queue rotates past it.
      expect(store.attempts[0]?.updated_at).not.toBe(stale);
    });

    it("has a keyed collect adopt the held attempt's key before it recovers it", async () => {
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      expect((await collect(store.subscription, async () => {}, "collect-key")).outcome).toBe(
        "collected"
      );
      expect(store.keys).toEqual({ psca_held: "collect-key" });
    });

    it("refuses a keyed collect for an attempt another key answers for", async () => {
      store.attempts = [
        heldAttempt({
          status: "sent",
          updated_at: stale,
          signature: SIGNATURE,
          last_valid_block_height: "150",
        }),
      ];
      store.keys = { psca_held: "first-key" };
      await expect(collect(store.subscription, async () => {}, "second-key")).rejects.toMatchObject(
        { code: "CONFLICT" }
      );
      expect(store.attempts[0]).toMatchObject({ status: "sent" });
    });

    it("moves the due time on past a confirmed attempt it never left", async () => {
      store.attempts = [heldAttempt({ status: "confirmed", signature: SIGNATURE })];
      const result = await collect();
      expect(result.outcome).toBe("collected");
      expect(chain.sends).toBe(0);
      expect(store.subscription.next_collection_due_at).toBe(iso(ANCHOR + HOUR));
    });
  });
});

describe("settleOrphanedDirectCollectionSend", () => {
  it.each([
    ["succeeded", "confirmed"],
    ["failed", "failed"],
    ["expired", "failed"],
    ["pending", "sent"],
  ] as const)("records a %s send as %s, writing only the attempt", async (outcome, status) => {
    chain.savedSend = outcome;
    store.subscription = subscription({ status: "canceled", next_collection_due_at: null });
    const attempt = heldAttempt({
      status: "sent",
      signature: SIGNATURE,
      last_valid_block_height: "150",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    store.attempts = [attempt];
    const before = { ...store.subscription };
    const settled = await settleOrphanedDirectCollectionSend({
      repo: orphanRepo(),
      rpc: {} as never,
      attempt,
    });
    expect(settled.status).toBe(status);
    expect(store.subscription).toEqual(before);
    // A read without a verdict takes its turn: the attempt is stamped, nothing else changes.
    if (outcome === "pending") expect(settled.updated_at).not.toBe("2026-01-01T00:00:00.000Z");
  });

  it("fails a stale attempt that never sent, writing only the attempt", async () => {
    store.subscription = subscription({ status: "canceled", next_collection_due_at: null });
    const attempt = heldAttempt({ signature: null, updated_at: "2026-01-01T00:00:00.000Z" });
    store.attempts = [attempt];
    const before = { ...store.subscription };
    const settled = await settleOrphanedDirectCollectionSend({
      repo: orphanRepo(),
      rpc: {} as never,
      attempt,
    });
    expect(settled).toMatchObject({
      status: "failed",
      error: "The collection was interrupted before it was sent",
    });
    expect(store.subscription).toEqual(before);
  });

  it("records a landed send on the period the chain charged", async () => {
    at(ANCHOR + 2n * HOUR);
    chain.landedAt = ANCHOR + HOUR + 1n;
    store.subscription = subscription({ status: "canceled", next_collection_due_at: null });
    const attempt = heldAttempt({
      status: "sent",
      signature: SIGNATURE,
      last_valid_block_height: "150",
    });
    store.attempts = [attempt];
    const settled = await settleOrphanedDirectCollectionSend({
      repo: orphanRepo(),
      rpc: {} as never,
      attempt,
    });
    expect(settled).toMatchObject({ status: "confirmed", due_at: iso(ANCHOR + HOUR) });
  });

  it("leaves a landed send whose event is unreadable open, and stamps it", async () => {
    chain.transaction = "unreadable";
    store.subscription = subscription({ status: "canceled", next_collection_due_at: null });
    const attempt = heldAttempt({
      status: "sent",
      signature: SIGNATURE,
      last_valid_block_height: "150",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    store.attempts = [attempt];
    const settled = await settleOrphanedDirectCollectionSend({
      repo: orphanRepo(),
      rpc: {} as never,
      attempt,
    });
    expect(settled).toMatchObject({ status: "sent", due_at: iso(ANCHOR) });
    expect(settled.updated_at).not.toBe("2026-01-01T00:00:00.000Z");
  });
});

/** The orphan settlement's repository: the fake, plus the subscription and plan reads. */
function orphanRepo() {
  return {
    ...fakeRepo(() => store),
    getSubscriptionById: async () => ({ ...store.subscription }),
    getPlanById: async () => plan,
  };
}

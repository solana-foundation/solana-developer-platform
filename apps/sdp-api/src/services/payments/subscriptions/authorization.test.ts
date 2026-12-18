import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  type KeyPairSigner,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { findPlanPda, findSubscriptionDelegationPda } from "@solana/subscriptions";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";

const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const MINT = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");

const chain = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  /** The on-chain error a submitted transaction confirms with; null when it succeeds. */
  confirmError: null as null | Record<string, unknown>,
  /** The subscription's status the moment the signed bytes were saved, before broadcast. */
  statusAtSave: null as null | string,
  readStatusAtSave: null as null | (() => string),
  /** The slot of the delegation account's latest transaction; null when it has none. */
  lifecycleSlot: null as null | bigint,
  /** What a read at or past that slot returns, when it differs from `delegation`. */
  pastLifecycle: undefined as undefined | null | Record<string, unknown>,
}));

vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@sdp/rpc/solana", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/solana")>()),
  getChainHeight: async () => ({ blockHeight: 900n, absoluteSlot: 900n }),
  confirmTransaction: async () => ({ confirmationStatus: "confirmed", err: chain.confirmError }),
  getSignaturesForAddress: async () =>
    chain.lifecycleSlot === null ? [] : [{ slot: chain.lifecycleSlot }],
  getSignatureStatuses: async (_rpc: unknown, signatures: readonly unknown[]) =>
    signatures.map(() => (chain.lifecycleSlot === null ? null : { slot: chain.lifecycleSlot })),
}));
vi.mock("@/middleware/rate-limit", () => ({ enforceRateLimit: async () => {} }));
vi.mock("@/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/services/audit.service", () => ({
  AuditService: class {
    beginCritical = async () => ({});
    completeCritical = async () => {};
  },
}));
vi.mock("@/services/sponsorship.service", () => ({
  resolveProjectSponsorshipScope: async () => ({}),
  resolveSponsoredFeePayer: async () => "",
  createSponsorshipFeePayment: async () => ({}),
}));
vi.mock("@/services/sponsorship-submission", () => ({
  submitSponsoredTransaction: async (input: {
    store: {
      persistSigned(send: {
        signature: string;
        signedTransaction: string;
        lastValidBlockHeight: string;
      }): Promise<void>;
    };
  }) => {
    await input.store.persistSigned({
      signature: "sig_submitted",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "1000",
    });
    chain.statusAtSave = chain.readStatusAtSave?.() ?? null;
    return "sig_submitted";
  },
}));

vi.mock("@solana/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/subscriptions")>();
  return {
    ...actual,
    fetchMaybeSubscriptionDelegation: async (
      _rpc: unknown,
      _address: unknown,
      config?: { minContextSlot?: bigint }
    ) => {
      const read =
        config?.minContextSlot !== undefined && chain.pastLifecycle !== undefined
          ? chain.pastLifecycle
          : chain.delegation;
      return read === null ? { exists: false } : { exists: true, data: read };
    },
  };
});
vi.mock("@/services/payments/recurring-payments/shared", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/payments/recurring-payments/shared")>();
  return {
    ...actual,
    resolvePlanRuntime: async () => ({
      amountBaseUnits: 25_000_000n,
      mint: MINT,
      tokenProgram: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    }),
  };
});

const {
  isAuthorizationPastTimeout,
  preparedTransactionFinish,
  settleSubscriptionAuthorization,
  submitSubscriptionPreparedTransaction,
  timeOutUnsettledAuthorization,
  verifySubscriberSignedTransaction,
} = await import("./authorization");

let subscriber: KeyPairSigner;
let feePayer: KeyPairSigner;
let stranger: KeyPairSigner;

beforeAll(async () => {
  [subscriber, feePayer, stranger] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);
});

/** A build in the shape SDP stores: fee payer first, the subscriber as the only other signer. */
function build(payer: Address = feePayer.address, memo = "subscribe") {
  return compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as never,
            lastValidBlockHeight: 1000n,
          },
          m
        ),
      (m) =>
        appendTransactionMessageInstructions(
          [
            {
              programAddress: MEMO_PROGRAM,
              accounts: [{ address: subscriber.address, role: 3 }],
              data: new TextEncoder().encode(memo),
            },
          ],
          m
        )
    )
  );
}

function storedBuild(transaction = build()) {
  return {
    id: "pspt_test",
    subscriber_address: subscriber.address,
    fee_payer: feePayer.address,
    unsigned_transaction: getBase64EncodedWireTransaction(transaction),
  };
}

describe("verifySubscriberSignedTransaction", () => {
  it("accepts the build signed by the subscriber alone", async () => {
    const unsigned = build();
    const signed = await partiallySignTransaction([subscriber.keyPair], unsigned);
    const bytes = await verifySubscriberSignedTransaction(
      storedBuild(unsigned),
      getBase64EncodedWireTransaction(signed)
    );
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("refuses other bytes, a missing or forged subscriber signature, and a fee-payer signature", async () => {
    const unsigned = build();
    const other = await partiallySignTransaction(
      [subscriber.keyPair],
      build(feePayer.address, "x")
    );
    await expect(
      verifySubscriberSignedTransaction(
        storedBuild(unsigned),
        getBase64EncodedWireTransaction(other)
      )
    ).rejects.toThrow("does not match the built transaction");

    await expect(
      verifySubscriberSignedTransaction(
        storedBuild(unsigned),
        getBase64EncodedWireTransaction(unsigned)
      )
    ).rejects.toThrow("missing the subscriber's signature");

    const signed = await partiallySignTransaction([subscriber.keyPair], unsigned);
    const forged = await partiallySignTransaction([stranger.keyPair], build(stranger.address));
    const swapped = {
      ...signed,
      signatures: {
        ...signed.signatures,
        [subscriber.address]: forged.signatures[stranger.address],
      },
    };
    await expect(
      verifySubscriberSignedTransaction(
        storedBuild(unsigned),
        getBase64EncodedWireTransaction(swapped as typeof signed)
      )
    ).rejects.toThrow("invalid subscriber signature");

    const both = await partiallySignTransaction([subscriber.keyPair, feePayer.keyPair], unsigned);
    await expect(
      verifySubscriberSignedTransaction(
        storedBuild(unsigned),
        getBase64EncodedWireTransaction(both)
      )
    ).rejects.toThrow("fee-payer signature");

    await expect(
      verifySubscriberSignedTransaction(storedBuild(unsigned), "not-base64!")
    ).rejects.toThrow("not a decodable");
  });
});

describe("settleSubscriptionAuthorization", () => {
  const plan = {
    id: "psp_test",
    organization_id: "org_test",
    project_id: "prj_test",
    owner_address: OWNER,
    program_plan_id: "7",
    period_hours: 720,
    program_plan_created_at: "1770000000",
    token: MINT,
    amount: "25.00",
  } as unknown as PaymentSubscriptionPlanRow;
  let updates: Record<string, unknown>[];
  let repo: PaymentSubscriptionsRepository;

  beforeEach(() => {
    updates = [];
    chain.lifecycleSlot = 100n;
    chain.pastLifecycle = undefined;
    repo = {
      getConfirmedPreparedTransactionSignature: async () => null,
      updateSubscription: async (input: Record<string, unknown>) => {
        updates.push(input);
        return {
          ...subscription(),
          status: input.status ?? "pending_authorization",
        } as PaymentSubscriptionRow;
      },
    } as unknown as PaymentSubscriptionsRepository;
  });

  function subscription(): PaymentSubscriptionRow {
    return {
      id: "psub_test",
      organization_id: "org_test",
      project_id: "prj_test",
      subscriber_address: subscriber.address,
      status: "pending_authorization",
      authorization_signature: null,
    } as unknown as PaymentSubscriptionRow;
  }

  async function delegation(overrides: Record<string, unknown> = {}) {
    const [planPda] = await findPlanPda({ owner: OWNER, planId: 7n });
    return {
      header: { delegator: subscriber.address, delegatee: planPda },
      terms: { amount: 25_000_000n, periodHours: 720n, createdAt: 1_770_000_000n },
      amountPulledInPeriod: 0n,
      currentPeriodStartTs: 1_770_001_000n,
      expiresAtTs: 0n,
      ...overrides,
    };
  }

  const settle = () =>
    settleSubscriptionAuthorization({
      repo,
      rpc: {} as never,
      subscription: subscription(),
      plan,
      authorizationSignature: "sig_auth",
    });

  // Every read is stamped, so a build nobody submitted does not hold the reconciler's queue.
  it("leaves a subscription pending while no delegation exists, stamping the read", async () => {
    chain.delegation = null;
    expect((await settle()).status).toBe("pending_authorization");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ expectedStatus: "pending_authorization" });
    expect(updates[0]).toHaveProperty("lastReconciledAt");
    expect(updates[0]).not.toHaveProperty("status");
  });

  it("activates on a matching delegation, with the chain's period start due at once", async () => {
    chain.delegation = await delegation();
    expect((await settle()).status).toBe("active");
    const [planPda] = await findPlanPda({ owner: OWNER, planId: 7n });
    const [pda] = await findSubscriptionDelegationPda({ planPda, subscriber: subscriber.address });
    expect(updates[0]).toMatchObject({
      status: "active",
      subscriptionPda: pda,
      authorizationSignature: "sig_auth",
      currentPeriodStartAt: new Date(1_770_001_000_000).toISOString(),
      nextCollectionDueAt: new Date(1_770_001_000_000).toISOString(),
      expectedStatus: "pending_authorization",
    });
  });

  it.each([
    ["another delegator", { header: { delegator: OWNER } }],
    ["other terms", { terms: { amount: 1n, periodHours: 720n, createdAt: 1_770_000_000n } }],
  ])("does not activate on %s", async (_label, overrides) => {
    const base = await delegation();
    chain.delegation = {
      ...base,
      ...overrides,
      header: { ...base.header, ...((overrides as { header?: object }).header ?? {}) },
    };
    expect((await settle()).status).toBe("pending_authorization");
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty("status");
  });

  it("records a cancel the subscriber made before SDP first read it", async () => {
    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
    chain.delegation = await delegation({ expiresAtTs: nowSeconds + 3_600n });
    expect((await settle()).status).toBe("canceling");
    expect(updates[0]).toMatchObject({
      status: "canceling",
      cancelAt: new Date(Number(nowSeconds + 3_600n) * 1000).toISOString(),
      authorizationSignature: "sig_auth",
    });

    updates = [];
    chain.delegation = await delegation({ expiresAtTs: 1_770_002_000n });
    expect((await settle()).status).toBe("canceled");
    expect(updates[0]).toMatchObject({
      status: "canceled",
      canceledAt: new Date(1_770_002_000_000).toISOString(),
      nextCollectionDueAt: null,
    });
  });

  it("adopts a cancel only from a read past the delegation's latest transaction", async () => {
    // A lagging node still shows a cancel the subscriber has since resumed.
    chain.delegation = await delegation({ expiresAtTs: 1_770_002_000n });
    chain.pastLifecycle = await delegation();
    expect((await settle()).status).toBe("active");
    expect(updates[0]).toMatchObject({ status: "active" });

    // With no transaction to read past, no read is known to be recent: the subscription waits.
    updates = [];
    chain.lifecycleSlot = null;
    chain.pastLifecycle = undefined;
    expect((await settle()).status).toBe("pending_authorization");
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty("status");
  });

  it("reads the landed authorization's signature when the caller has none", async () => {
    chain.delegation = await delegation();
    repo = {
      ...repo,
      getConfirmedPreparedTransactionSignature: async () => "sig_from_build",
    } as unknown as PaymentSubscriptionsRepository;
    await settleSubscriptionAuthorization({
      repo,
      rpc: {} as never,
      subscription: subscription(),
      plan,
      authorizationSignature: null,
    });
    expect(updates[0]).toMatchObject({
      status: "active",
      authorizationSignature: "sig_from_build",
    });
  });
});

describe("submitSubscriptionPreparedTransaction (authorize)", () => {
  const plan = {
    id: "psp_test",
    organization_id: "org_test",
    project_id: "prj_test",
    owner_address: OWNER,
    program_plan_id: "7",
    period_hours: 720,
    program_plan_created_at: "1770000000",
    status: "active",
    token: MINT,
    amount: "25.00",
  } as unknown as PaymentSubscriptionPlanRow;

  type Move = { from: string; to: string } | null;

  /** One subscription and its authorize build, written under the Postgres repository's guards. */
  function world() {
    let subscription = {
      id: "psub_test",
      organization_id: "org_test",
      project_id: "prj_test",
      subscriber_address: subscriber.address,
      status: "pending_authorization",
      authorization_signature: null,
    } as unknown as PaymentSubscriptionRow;
    const unsigned = build();
    let transaction = {
      ...storedBuild(unsigned),
      organization_id: "org_test",
      project_id: "prj_test",
      subscription_id: "psub_test",
      operation: "authorize",
      status: "built",
      last_valid_block_height: "1000",
      submitted_at: null as string | null,
      signature: null as string | null,
    } as unknown as PaymentSubscriptionPreparedTransactionRow;
    const move = (step: Move, required: boolean) => {
      if (step === null) return true;
      if (subscription.status !== step.from) return !required;
      subscription = { ...subscription, status: step.to } as PaymentSubscriptionRow;
      return true;
    };
    const repo = {
      getSubscriptionById: async () => subscription,
      getPreparedTransactionById: async () => transaction,
      claimPreparedTransactionSubmission: async (input: { claimedAt: string }) => {
        if (transaction.status !== "built") return null;
        transaction = { ...transaction, status: "submitting", submitted_at: input.claimedAt };
        return transaction;
      },
      releasePreparedTransactionClaim: async () => {
        if (transaction.status !== "submitting") return null;
        transaction = { ...transaction, status: "built", submitted_at: null };
        return transaction;
      },
      recordPreparedTransactionSubmission: async (input: {
        subscriptionMove: Move;
        signature: string;
      }) => {
        if (transaction.status !== "submitting") return null;
        if (!move(input.subscriptionMove, true)) return null;
        transaction = { ...transaction, status: "submitted", signature: input.signature };
        return transaction;
      },
      finishPreparedTransaction: async (input: { subscriptionMove: Move; status: string }) => {
        if (transaction.status !== "submitted") return null;
        transaction = {
          ...transaction,
          status: input.status,
        } as PaymentSubscriptionPreparedTransactionRow;
        move(input.subscriptionMove, false);
        return transaction;
      },
      updateSubscription: async (input: { status?: string; expectedStatus?: string }) => {
        if (input.expectedStatus !== undefined && input.expectedStatus !== subscription.status) {
          return null;
        }
        subscription = {
          ...subscription,
          status: input.status ?? subscription.status,
        } as PaymentSubscriptionRow;
        return subscription;
      },
    } as unknown as PaymentSubscriptionsRepository;
    chain.readStatusAtSave = () => subscription.status;
    return {
      repo,
      unsigned,
      subscription: () => subscription,
      transaction: () => transaction,
    };
  }

  async function submit(state: ReturnType<typeof world>) {
    const signed = await partiallySignTransaction([subscriber.keyPair], state.unsigned);
    return submitSubscriptionPreparedTransaction({
      c: {} as never,
      env: {} as never,
      repo: state.repo,
      subscription: state.subscription(),
      plan,
      build: state.transaction(),
      signedTransaction: getBase64EncodedWireTransaction(signed),
      requestId: null,
      settle: (rpc, subscription, signature) =>
        settleSubscriptionAuthorization({
          repo: state.repo,
          rpc,
          subscription,
          plan,
          authorizationSignature: signature,
        }),
    });
  }

  beforeEach(async () => {
    chain.confirmError = null;
    chain.statusAtSave = null;
    const [planPda] = await findPlanPda({ owner: OWNER, planId: 7n });
    chain.delegation = {
      header: { delegator: subscriber.address, delegatee: planPda },
      terms: { amount: 25_000_000n, periodHours: 720n, createdAt: 1_770_000_000n },
      amountPulledInPeriod: 0n,
      currentPeriodStartTs: 1_770_001_000n,
      expiresAtTs: 0n,
    };
  });

  it("holds the subscription authorizing from the save, then activates it from the chain", async () => {
    const state = world();
    const result = await submit(state);
    expect(chain.statusAtSave).toBe("authorizing");
    expect(result.transaction.status).toBe("confirmed");
    expect(result.subscription.status).toBe("active");
  });

  it("returns the subscription to pending when the authorize fails on chain", async () => {
    chain.confirmError = { InstructionError: [0, "Custom"] };
    const state = world();
    const result = await submit(state);
    expect(chain.statusAtSave).toBe("authorizing");
    expect(result.transaction.status).toBe("failed");
    expect(result.subscription.status).toBe("pending_authorization");
  });

  it("refuses a second authorize build while the first is authorizing", async () => {
    const { buildSubscriptionAuthorization } = await import("./authorization");
    await expect(
      buildSubscriptionAuthorization({
        env: {} as never,
        repo: {} as never,
        subscription: { status: "authorizing" } as unknown as PaymentSubscriptionRow,
        plan,
        createdBy: null,
        initiatedByKeyId: null,
      })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Only a subscription pending authorization can be authorized",
    });
  });
});

describe("preparedTransactionFinish", () => {
  it.each([
    ["succeeded", "authorize", { status: "confirmed", error: null, subscriptionMove: null }],
    [
      "failed",
      "authorize",
      {
        status: "failed",
        error: "The transaction failed on chain",
        subscriptionMove: { from: "authorizing", to: "pending_authorization" },
      },
    ],
    [
      "expired",
      "authorize",
      {
        status: "failed",
        error: "The transaction expired without landing",
        subscriptionMove: { from: "authorizing", to: "pending_authorization" },
      },
    ],
    [
      "failed",
      "cancel",
      { status: "failed", error: "The transaction failed on chain", subscriptionMove: null },
    ],
    ["pending", "authorize", null],
  ] as const)("finishes a %s %s send as the one mapping says", (outcome, operation, expected) => {
    expect(preparedTransactionFinish(outcome, operation)).toEqual(expected);
  });
});

describe("isAuthorizationPastTimeout", () => {
  const now = new Date("2026-12-08T12:00:00.000Z");
  const authorize = (submitted_at: string | null) => ({
    operation: "authorize" as const,
    submitted_at,
  });

  it("compares the submit instant, reading an offset-free stamp as UTC", () => {
    expect(isAuthorizationPastTimeout(authorize("2026-12-08 11:40:00"), now)).toBe(true);
    expect(isAuthorizationPastTimeout(authorize("2026-12-08T17:25:00+05:30"), now)).toBe(false);
  });

  it("is never past the timeout for an unreadable or absent stamp", () => {
    expect(isAuthorizationPastTimeout(authorize("not a timestamp"), now)).toBe(false);
    expect(isAuthorizationPastTimeout(authorize(null), now)).toBe(false);
  });
});

describe("timeOutUnsettledAuthorization", () => {
  const now = new Date("2026-12-08T12:00:00.000Z");
  const longAgo = "2026-12-08T11:40:00.000Z";
  const recently = "2026-12-08T11:55:00.000Z";
  let writes: Record<string, unknown>[];

  function run(build: Record<string, unknown> | null) {
    writes = [];
    const subscription = {
      id: "psub_test",
      organization_id: "org_test",
      project_id: "prj_test",
      status: "authorizing",
    } as unknown as PaymentSubscriptionRow;
    const repo = {
      getLatestSentPreparedTransaction: async () => build,
      updateSubscription: async (input: Record<string, unknown>) => {
        writes.push(input);
        return { ...subscription, status: input.status } as PaymentSubscriptionRow;
      },
    } as unknown as PaymentSubscriptionsRepository;
    return timeOutUnsettledAuthorization({ repo, subscription, now });
  }

  it("returns a landed authorize whose delegation does not settle it, past the timeout", async () => {
    const result = await run({
      operation: "authorize",
      status: "confirmed",
      submitted_at: longAgo,
    });
    expect(result.status).toBe("pending_authorization");
    expect(writes).toEqual([
      expect.objectContaining({
        status: "pending_authorization",
        expectedStatus: "authorizing",
      }),
    ]);
  });

  it("leaves a landed authorize inside the timeout, for the next delegation read", async () => {
    const result = await run({
      operation: "authorize",
      status: "confirmed",
      submitted_at: recently,
    });
    expect(result.status).toBe("authorizing");
    expect(writes).toEqual([]);
  });

  it("leaves a submitted authorize to the submitted pass, which reads its send", async () => {
    const result = await run({
      operation: "authorize",
      status: "submitted",
      submitted_at: longAgo,
    });
    expect(result.status).toBe("authorizing");
    expect(writes).toEqual([]);
  });

  it("returns an authorizing subscription whose authorize never recorded a live send", async () => {
    expect((await run(null)).status).toBe("pending_authorization");
    expect(
      (await run({ operation: "authorize", status: "failed", submitted_at: recently })).status
    ).toBe("pending_authorization");
  });
});

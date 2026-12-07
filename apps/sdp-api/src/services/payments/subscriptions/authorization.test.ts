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
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";

const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const MINT = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");

const chain = vi.hoisted(() => ({ delegation: null as null | Record<string, unknown> }));

vi.mock("@solana/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/subscriptions")>();
  return {
    ...actual,
    fetchMaybeSubscriptionDelegation: async () =>
      chain.delegation === null ? { exists: false } : { exists: true, data: chain.delegation },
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

const { settleSubscriptionAuthorization, verifySubscriberSignedTransaction } = await import(
  "./authorization"
);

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
    repo = {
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

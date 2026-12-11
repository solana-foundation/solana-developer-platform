import { apiTestSupport } from "@sdp/api/test-support";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  address,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type KeyPairSigner,
  partiallySignTransaction,
} from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  cleanupIntegrationSuite,
  createFundedIntegrationWallet,
  initIntegrationSuite,
  RUN_INTEGRATION_TESTS,
  requestWithApiKey,
} from "#/helpers/integration";
import { env } from "#env-impl";

/**
 * PRO-2493 on a local Surfpool fork with Kora in front: a direct subscription plan created on
 * chain by SDP, and an external subscriber holding no SOL who authorizes, cancels and resumes
 * through SDP's build and submit, with SDP's sponsor paying every fee and rent. The reconciler
 * then picks up a cancel that took effect.
 */

const { reconcileSubscriptions } = apiTestSupport;

const USDC = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const PERIOD_HOURS = 1;
const TEST_TIMEOUT_MS = 600_000;
const api = requestWithApiKey();

const planSchema = z.object({
  data: z.object({
    subscriptionPlan: z.object({
      id: z.string(),
      status: z.string(),
      planPda: z.string().nullable(),
      activatedAt: z.string().nullable(),
    }),
  }),
});
const subscriptionSchema = z.object({
  id: z.string(),
  status: z.string(),
  subscriptionPda: z.string().nullable(),
  currentPeriodStartAt: z.string().nullable(),
  nextCollectionDueAt: z.string().nullable(),
  cancelAt: z.string().nullable(),
});
const subscriptionResponseSchema = z.object({
  data: z.object({ subscription: subscriptionSchema }),
});
const preparedSchema = z.object({
  data: z.object({
    subscription: subscriptionSchema,
    preparedTransaction: z.object({
      id: z.string(),
      operation: z.string(),
      status: z.string(),
      transaction: z.string(),
      requiredSigners: z.array(z.string()),
      signature: z.string().nullable(),
    }),
  }),
});
const idSchema = z.object({
  data: z.object({ counterparty: z.object({ id: z.string() }) }),
});
const surfnetResponseSchema = z.object({ error: z.object({ message: z.string() }).optional() });

async function surfnetCheat(method: `surfnet_${string}`, params: readonly unknown[]) {
  const response = await fetch(env.SOLANA_RPC_URL ?? "", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = surfnetResponseSchema.parse(await response.json());
  if (body.error) throw new Error(`${method} failed: ${body.error.message}`);
}

async function chainTimeMs(): Promise<number> {
  const call = async (method: string, params: unknown[]) => {
    const response = await fetch(env.SOLANA_RPC_URL ?? "", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return z.object({ result: z.unknown() }).parse(await response.json()).result;
  };
  const slot = z.number().parse(await call("getSlot", [{ commitment: "confirmed" }]));
  return z.number().parse(await call("getBlockTime", [slot])) * 1000;
}

async function post(path: string, body: Record<string, unknown>, expectedStatus: number) {
  const response = await api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: 180_000,
  });
  expect(response.status, await response.clone().text()).toBe(expectedStatus);
  return response.json();
}

/** Signs the build as the subscriber and submits it, as a partner's client would. */
async function signAndSubmit(
  subscriber: KeyPairSigner,
  subscriptionId: string,
  built: z.infer<typeof preparedSchema>
) {
  const prepared = built.data.preparedTransaction;
  expect(prepared.requiredSigners[0]).toBe(subscriber.address);
  const unsigned = getTransactionDecoder().decode(getBase64Encoder().encode(prepared.transaction));
  const signed = await partiallySignTransaction([subscriber.keyPair], unsigned);
  return preparedSchema.parse(
    await post(
      `/v1/payments/subscriptions/${subscriptionId}/prepared-transactions/${prepared.id}/submit`,
      { signedTransaction: getBase64EncodedWireTransaction(signed) },
      200
    )
  );
}

describe.skipIf(!RUN_INTEGRATION_TESTS)("direct subscriptions (Surfpool)", () => {
  let ownerWalletId: string;
  let subscriber: KeyPairSigner;
  let counterpartyId: string;

  beforeAll(async () => {
    await initIntegrationSuite();
    const owner = await createFundedIntegrationWallet({
      label: "Direct subscription merchant",
      fundLamports: 50_000_000,
    });
    ownerWalletId = owner.walletId;
    subscriber = await generateKeyPairSigner();
    await surfnetCheat("surfnet_setTokenAccount", [
      subscriber.address,
      USDC,
      { amount: 100_000_000 },
    ]);
    counterpartyId = idSchema.parse(
      await post(
        "/v1/counterparties",
        { entityType: "individual", displayName: "Direct subscriber" },
        201
      )
    ).data.counterparty.id;
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await cleanupIntegrationSuite();
  });

  it("activates a plan on chain, then authorizes, cancels and resumes a subscriber with no SOL", {
    timeout: TEST_TIMEOUT_MS,
  }, async () => {
    const draft = planSchema.parse(
      await post(
        "/v1/payments/subscription-plans",
        {
          ownerWalletId,
          token: USDC,
          amount: "1",
          periodHours: PERIOD_HOURS,
          destination: { type: "wallet", walletId: ownerWalletId },
        },
        201
      )
    ).data.subscriptionPlan;
    expect(draft.status).toBe("draft");

    const active = planSchema.parse(
      await post(`/v1/payments/subscription-plans/${draft.id}/activate`, {}, 200)
    ).data.subscriptionPlan;
    expect(active).toMatchObject({ status: "active", planPda: expect.any(String) });
    expect(active.activatedAt).not.toBeNull();

    const pending = subscriptionResponseSchema.parse(
      await post(
        "/v1/payments/subscriptions",
        { planId: draft.id, counterpartyId, subscriberAddress: subscriber.address },
        201
      )
    ).data.subscription;
    expect(pending.status).toBe("pending_authorization");

    const authorization = preparedSchema.parse(
      await post(
        `/v1/payments/subscriptions/${pending.id}/authorize/build-unsigned-transaction`,
        {},
        201
      )
    );
    const authorized = await signAndSubmit(subscriber, pending.id, authorization);
    expect(authorized.data.preparedTransaction).toMatchObject({
      status: "confirmed",
      signature: expect.any(String),
    });
    expect(authorized.data.subscription).toMatchObject({
      status: "active",
      subscriptionPda: expect.any(String),
    });
    // Charge at signup: due at the chain's period start.
    expect(authorized.data.subscription.nextCollectionDueAt).toBe(
      authorized.data.subscription.currentPeriodStartAt
    );
    // The sponsor paid every lamport: the subscriber still holds none.
    const balance = await fetch(env.SOLANA_RPC_URL ?? "", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBalance",
        params: [subscriber.address],
      }),
    }).then(async (response) =>
      z.object({ result: z.object({ value: z.number() }) }).parse(await response.json())
    );
    expect(balance.result.value).toBe(0);

    const cancel = preparedSchema.parse(
      await post(
        `/v1/payments/subscriptions/${pending.id}/cancel/build-unsigned-transaction`,
        {},
        201
      )
    );
    const canceling = await signAndSubmit(subscriber, pending.id, cancel);
    expect(canceling.data.subscription.status).toBe("canceling");
    expect(canceling.data.subscription.cancelAt).not.toBeNull();

    const resume = preparedSchema.parse(
      await post(
        `/v1/payments/subscriptions/${pending.id}/resume/build-unsigned-transaction`,
        {},
        201
      )
    );
    const resumed = await signAndSubmit(subscriber, pending.id, resume);
    expect(resumed.data.subscription).toMatchObject({ status: "active", cancelAt: null });

    // Cancel again and let the period end: the reconciler records it as canceled.
    const finalCancel = preparedSchema.parse(
      await post(
        `/v1/payments/subscriptions/${pending.id}/cancel/build-unsigned-transaction`,
        {},
        201
      )
    );
    await signAndSubmit(subscriber, pending.id, finalCancel);
    const travelTo = (await chainTimeMs()) + (PERIOD_HOURS * 60 + 10) * 60_000;
    await surfnetCheat("surfnet_timeTravel", [{ absoluteTimestamp: travelTo }]);
    // The reconciler compares the delegation's end with the API's clock; Surfpool moved only the
    // chain's, so the API's clock follows it for this one run. It takes the travel target, not a
    // block time read back: Surfpool 1.7+ moves the Clock without confirming a block, so the
    // confirmed slot's block time is still the old one.
    vi.useFakeTimers({ now: travelTo, toFake: ["Date"] });
    try {
      await reconcileSubscriptions(env);
    } finally {
      vi.useRealTimers();
    }
    const ended = subscriptionResponseSchema.parse(
      await (await api(`/v1/payments/subscriptions/${pending.id}`)).json()
    ).data.subscription;
    expect(ended.status).toBe("canceled");

    // A merchant stop on the same plan for another subscriber needs no chain at all.
    const other = await generateKeyPairSigner();
    const second = subscriptionResponseSchema.parse(
      await post(
        "/v1/payments/subscriptions",
        {
          planId: draft.id,
          counterpartyId: await secondCounterparty(),
          subscriberAddress: other.address,
        },
        201
      )
    ).data.subscription;
    const stopped = subscriptionResponseSchema.parse(
      await post(`/v1/payments/subscriptions/${second.id}/cancel`, {}, 200)
    ).data.subscription;
    expect(stopped.status).toBe("canceled");
  });
});

async function secondCounterparty(): Promise<string> {
  return idSchema.parse(
    await post(
      "/v1/counterparties",
      { entityType: "individual", displayName: "Second direct subscriber" },
      201
    )
  ).data.counterparty.id;
}

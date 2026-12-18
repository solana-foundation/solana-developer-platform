import assert from "node:assert/strict";
import type { PaymentSubscription, PaymentSubscriptionPlan } from "@sdp/types/payments";
import {
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { identifySubscriptionsInstruction } from "@solana/subscriptions";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { createPostgresCounterpartiesRepository } from "@/db/repositories/counterparty.repository.postgres";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import { app } from "@/index";
import { IDEMPOTENT_REPLAYED_HEADER } from "@/middleware/idempotency";
import { errorResponseSchema, successResponseSchema } from "@/openapi/schemas/base";
import {
  paymentSubscriptionListResponseSchema,
  paymentSubscriptionPlanListResponseSchema,
  paymentSubscriptionPlanResponseSchema,
  paymentSubscriptionPreparedTransactionResponseSchema,
  paymentSubscriptionResponseSchema,
} from "@/openapi/schemas/payments";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { epochInfoResult, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import {
  DEVNET_USDC_MINT,
  installPaymentsRouteTestHooks,
  MAINNET_USDC_MINT,
  rehomeTestApiKeyToProduction,
  seedCachedKey,
  seedCounterparty,
  seedProductionPrivyWallet,
  seedProjectPrivyWallet,
  TEST_API_KEY,
  TEST_ORG,
  TEST_PRODUCTION_PROJECT_ID,
  TEST_PROJECT,
  TEST_USER,
  TEST_WALLET_ID,
  updateSeededWalletPublicKey,
} from "@/test/helpers/payments-routes";
import { required } from "@/test/helpers/required";
import { TEST_MOCK_FEE_PAYER } from "@/test/helpers/sponsor-signing";
import { mintAccountInfoResult } from "@/test/helpers/token-mints";

const PLANS = "/v1/payments/subscription-plans";
const SUBSCRIPTIONS = "/v1/payments/subscriptions";
/** The seeded custody wallet's address: the plan owner. */
const OWNER = TEST_SOLANA_ADDRESSES.wallet1;
/** An address outside the organization's SDP wallets. */
const SUBSCRIBER = TEST_SOLANA_ADDRESSES.wallet2;
const RECEIVER = TEST_SOLANA_ADDRESSES.wallet3;
/** The address of the puller wallet `seedPullerWallet` adds; it shares RECEIVER's, so a collection pays into OWNER. */
const PULLER = TEST_SOLANA_ADDRESSES.wallet3;
/** The on-chain plan address an activation would record; any valid address stands in. */
const PLAN_PDA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const CUSTODY_SUBSCRIBER_REFUSAL = {
  code: "CONFLICT",
  message:
    "The subscriber is one of this organization's SDP wallets. Use a recurring payment to pay from an SDP wallet.",
} as const;

function get(path: string) {
  return app.request(path, { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } }, env);
}

function send(
  method: "POST" | "PATCH",
  path: string,
  body: Record<string, unknown>,
  idempotencyKey: string | null
) {
  const headers = new Headers({
    Authorization: `Bearer ${TEST_API_KEY.raw}`,
    "Content-Type": "application/json",
  });
  if (idempotencyKey !== null) headers.set("Idempotency-Key", idempotencyKey);
  return app.request(path, { method, headers, body: JSON.stringify(body) }, env);
}

async function errorOf(res: Response) {
  return errorResponseSchema.parse(await res.json()).error;
}

async function createPlan(fields: Record<string, unknown> = {}): Promise<PaymentSubscriptionPlan> {
  const res = await send(
    "POST",
    PLANS,
    {
      ownerWalletId: TEST_WALLET_ID,
      token: DEVNET_USDC_MINT,
      amount: "25.00",
      periodHours: 720,
      ...fields,
    },
    null
  );
  expect(res.status).toBe(201);
  return successResponseSchema(paymentSubscriptionPlanResponseSchema).parse(await res.json()).data
    .subscriptionPlan;
}

async function getPlan(planId: string): Promise<PaymentSubscriptionPlan> {
  const res = await get(`${PLANS}/${planId}`);
  expect(res.status).toBe(200);
  return successResponseSchema(paymentSubscriptionPlanResponseSchema).parse(await res.json()).data
    .subscriptionPlan;
}

async function updatePlan(
  planId: string,
  body: Record<string, unknown>
): Promise<PaymentSubscriptionPlan> {
  const res = await send("PATCH", `${PLANS}/${planId}`, body, null);
  expect(res.status).toBe(200);
  return successResponseSchema(paymentSubscriptionPlanResponseSchema).parse(await res.json()).data
    .subscriptionPlan;
}

function postSubscription(
  body: { planId: string; counterpartyId: string; subscriberAddress: string },
  idempotencyKey: string | null
) {
  return send("POST", SUBSCRIPTIONS, body, idempotencyKey);
}

async function subscribe(planId: string): Promise<PaymentSubscription> {
  const res = await postSubscription(
    { planId, counterpartyId: await seedCounterparty(), subscriberAddress: SUBSCRIBER },
    null
  );
  expect(res.status).toBe(201);
  return successResponseSchema(paymentSubscriptionResponseSchema).parse(await res.json()).data
    .subscription;
}

async function getSubscription(subscriptionId: string): Promise<PaymentSubscription> {
  const res = await get(`${SUBSCRIPTIONS}/${subscriptionId}`);
  expect(res.status).toBe(200);
  return successResponseSchema(paymentSubscriptionResponseSchema).parse(await res.json()).data
    .subscription;
}

/**
 * Stands in for `POST /:planId/activate`, which creates the plan on chain and turns it active once
 * it reads it back; the plan-activation service tests cover that.
 */
async function activatePlan(planId: string): Promise<PaymentSubscriptionPlan> {
  const plan = await getPlan(planId);
  const puller = required(
    await getDb(env)
      .prepare("SELECT id FROM custody_wallets WHERE wallet_id = ?")
      .bind(plan.pullerWalletId ?? plan.ownerWalletId)
      .first<{ id: string }>()
  );
  const repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
  const key = { planId, organizationId: TEST_ORG.id, projectId: TEST_PROJECT.id };
  const draft = required(await repo.getPlanById(key));
  required(
    await repo.markPlanActive({
      ...key,
      expectedUpdatedAt: draft.updated_at,
      planPda: PLAN_PDA,
      programPlanCreatedAt: "1770000000",
      pullerCustodyWalletId: puller.id,
      activatedAt: new Date().toISOString(),
    })
  );
  return getPlan(planId);
}

/** Stands in for the subscriber's authorization landing on chain: no route records it. */
async function markAuthorized(subscriptionId: string): Promise<void> {
  const now = new Date().toISOString();
  required(
    await createPostgresPaymentSubscriptionsRepository(getDb(env)).updateSubscription({
      subscriptionId,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT.id,
      status: "active",
      currentPeriodStartAt: now,
      nextCollectionDueAt: now,
      expectedStatus: "pending_authorization",
      updatedAt: now,
    })
  );
}

/** A second custody wallet in the project, at an address other than the owner's. */
function seedPullerWallet(): Promise<string> {
  return seedProjectPrivyWallet({
    organizationId: TEST_ORG.id,
    projectId: TEST_PROJECT.id,
    createdBy: TEST_USER.id,
    custodyWalletId: "cwlt_subscription_puller",
    publicKey: PULLER,
  });
}

async function storedSubscriptionCount(): Promise<number> {
  const row = required(
    await getDb(env)
      .prepare("SELECT COUNT(*)::integer AS count FROM payment_subscriptions WHERE project_id = ?")
      .bind(TEST_PROJECT.id)
      .first<{ count: number }>()
  );
  return row.count;
}

/** What the signer is asked to sign: who signs, and each instruction's program and kind. */
function decodePrepared(prepared: { serialized: string }) {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(prepared.serialized)
  );
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  assert("instructions" in message, "Expected a compiled message with instructions");
  const instructions = message.instructions.map((instruction) => ({
    program: required(message.staticAccounts[instruction.programAddressIndex]),
    data: required(instruction.data),
  }));
  return {
    signers: new Set(Object.keys(transaction.signatures)),
    instructions,
    kinds: instructions.map(({ program, data }) => [
      program,
      identifySubscriptionsInstruction(data),
    ]),
  };
}

describe("Payments routes — subscriptions", () => {
  installPaymentsRouteTestHooks();
  const rpc = installClusterRpcStub();

  beforeEach(() => {
    rpc.answer("getAccountInfo", mintAccountInfoResult({ decimals: 6, extensions: null }));
    rpc.answer("getEpochInfo", epochInfoResult({ absoluteSlot: 900, blockHeight: 900 }));
  });

  it("stores a Production plan's USDC as the mainnet mint", async () => {
    await seedProductionPrivyWallet({
      custodyWalletId: "cwlt_subscription_plan_production",
      publicKey: TEST_SOLANA_ADDRESSES.wallet3,
    });
    const ownerWallet = required(
      await getDb(env)
        .prepare("SELECT wallet_id FROM custody_wallets WHERE id = ?")
        .bind("cwlt_subscription_plan_production")
        .first<{ wallet_id: string }>()
    );

    const planRes = await send(
      "POST",
      PLANS,
      { ownerWalletId: ownerWallet.wallet_id, token: "USDC", amount: "25.00", periodHours: 720 },
      "plan-production-usdc"
    );

    expect(planRes.status).toBe(201);
    const planBody = successResponseSchema(paymentSubscriptionPlanResponseSchema).parse(
      await planRes.json()
    );
    expect(planBody.data.subscriptionPlan).toMatchObject({
      projectId: TEST_PRODUCTION_PROJECT_ID,
      token: MAINNET_USDC_MINT,
    });
  });

  it("refuses a plan amount finer than USDC's decimals with 400 and stores no plan", async () => {
    const planRes = await send(
      "POST",
      PLANS,
      {
        ownerWalletId: TEST_WALLET_ID,
        token: DEVNET_USDC_MINT,
        amount: "1.0000001",
        periodHours: 720,
      },
      null
    );

    expect(planRes.status).toBe(400);
    expect((await errorOf(planRes)).code).toBe("BAD_REQUEST");
    const stored = await getDb(env)
      .prepare(
        "SELECT COUNT(*)::integer AS count FROM payment_subscription_plans WHERE project_id = ?"
      )
      .bind(TEST_PROJECT.id)
      .first<{ count: number }>();
    expect(stored).toEqual({ count: 0 });
  });

  it("refuses a plan create that names its on-chain plan id or its status, storing nothing", async () => {
    await createPlan();
    const base = {
      ownerWalletId: TEST_WALLET_ID,
      token: DEVNET_USDC_MINT,
      amount: "10.00",
      periodHours: 24,
    };

    const withPlanId = await send("POST", PLANS, { ...base, programPlanId: "1" }, null);
    const withStatus = await send("POST", PLANS, { ...base, status: "active" }, null);

    expect(withPlanId.status).toBe(400);
    expect(withStatus.status).toBe(400);
    const stored = await getDb(env)
      .prepare(
        "SELECT COUNT(*)::integer AS count FROM payment_subscription_plans WHERE project_id = ?"
      )
      .bind(TEST_PROJECT.id)
      .first<{ count: number }>();
    expect(stored).toEqual({ count: 1 });
  });

  it("lets a key that signs with no wallet archive a project plan", async () => {
    const plan = await createPlan();
    await seedCachedKey({ walletScope: "selected", walletIds: [] });

    const archived = await updatePlan(plan.id, { status: "archived" });

    expect(archived).toMatchObject({ id: plan.id, status: "archived" });
  });

  it("refuses to archive a plan while an activation holds it activating", async () => {
    const plan = await createPlan();
    const repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
    const key = { planId: plan.id, organizationId: TEST_ORG.id, projectId: TEST_PROJECT.id };
    const draft = required(await repo.getPlanById(key));
    required(
      await repo.claimPlanActivation({
        ...key,
        expectedUpdatedAt: draft.updated_at,
        claimedAt: new Date().toISOString(),
        staleBefore: "2026-01-01T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );

    const res = await send("PATCH", `${PLANS}/${plan.id}`, { status: "archived" }, null);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: "CONFLICT",
      message: "This plan is being activated. Retry once that activation settles.",
    });
    expect((await getPlan(plan.id)).status).toBe("activating");
  });

  it("replays a plan update with the same key and refuses the key with a different payload", async () => {
    const plan = await createPlan();
    const path = `${PLANS}/${plan.id}`;
    const once = { metadataUri: "https://sdp.dev/plan-once.json" };

    const first = await send("PATCH", path, once, "plan-update-once");
    const replay = await send("PATCH", path, once, "plan-update-once");
    const changed = await send("PATCH", path, { status: "archived" }, "plan-update-once");

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
    expect(await replay.json()).toEqual(await first.json());
    expect(changed.status).toBe(422);
    expect((await errorOf(changed)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await getPlan(plan.id)).toMatchObject({
      status: "draft",
      metadataUri: once.metadataUri,
    });
  });

  it("stores a draft plan's fields, edits it as a draft, and only activation makes it active", async () => {
    const pullerWalletId = await seedPullerWallet();
    const plan = await createPlan({
      destination: { type: "wallet", walletId: TEST_WALLET_ID },
      metadataUri: "https://sdp.dev/plan.json",
    });
    expect(plan).toMatchObject({
      ownerWalletId: TEST_WALLET_ID,
      ownerAddress: OWNER,
      token: DEVNET_USDC_MINT,
      amount: "25.00",
      periodHours: 720,
      planPda: null,
      pullerWalletId: null,
      metadataUri: "https://sdp.dev/plan.json",
      destination: { type: "wallet", walletId: TEST_WALLET_ID },
      destinationAddress: OWNER,
      activatedAt: null,
      status: "draft",
    });
    const edited = await updatePlan(plan.id, {
      pullerWalletId,
      metadataUri: "https://sdp.dev/plan-active.json",
    });
    expect(edited).toMatchObject({
      status: "draft",
      pullerWalletId,
      pullerAddress: PULLER,
      metadataUri: "https://sdp.dev/plan-active.json",
    });
    expect(await getPlan(plan.id)).toEqual(edited);

    // A PATCH never activates: only `POST /:planId/activate` does, after reading the plan back from chain.
    const patchActive = await send("PATCH", `${PLANS}/${plan.id}`, { status: "active" }, null);
    expect(patchActive.status).toBe(400);
    expect((await getPlan(plan.id)).status).toBe("draft");

    const active = await activatePlan(plan.id);
    expect(active).toMatchObject({ status: "active", planPda: PLAN_PDA });
    expect(active.activatedAt).not.toBeNull();
    const listed = successResponseSchema(paymentSubscriptionPlanListResponseSchema).parse(
      await (await get(`${PLANS}?status=active`)).json()
    );
    expect(listed.data.subscriptionPlans.map(({ id, planPda }) => [id, planPda])).toEqual([
      [plan.id, PLAN_PDA],
    ]);
  });

  it("reads a plan of this project by id and lists plans by status", async () => {
    const draft = await createPlan();
    const active = await activatePlan((await createPlan()).id);
    const listedIds = async (query: string) =>
      successResponseSchema(paymentSubscriptionPlanListResponseSchema)
        .parse(await (await get(`${PLANS}?${query}`)).json())
        .data.subscriptionPlans.map(({ id }) => id);

    expect(await getPlan(draft.id)).toEqual(draft);
    expect(await listedIds("status=draft")).toEqual([draft.id]);
    expect(await listedIds("status=active")).toEqual([active.id]);
  });

  it("refuses a destination counterparty outside the project before the Idempotency-Key", async () => {
    const res = await send(
      "POST",
      PLANS,
      {
        ownerWalletId: TEST_WALLET_ID,
        token: DEVNET_USDC_MINT,
        amount: "25.00",
        periodHours: 720,
        destination: {
          type: "counterparty_account",
          counterpartyId: "cp_foreign",
          counterpartyAccountId: "cpa_foreign",
        },
      },
      "plan-foreign-destination"
    );
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toEqual({ code: "NOT_FOUND", message: "Counterparty not found" });
    const stored = await getDb(env)
      .prepare("SELECT count(*)::int AS n FROM idempotency_keys WHERE idempotency_key = ?")
      .bind("plan-foreign-destination")
      .first<{ n: number }>();
    expect(stored?.n ?? 0).toBe(0);
  });

  it("returns UTC milliseconds for legacy subscription plan timestamps", async () => {
    const plan = await createPlan();
    await getDb(env).execute(
      "UPDATE payment_subscription_plans SET created_at = ?, updated_at = ? WHERE id = ?",
      ["2026-10-19 23:01:00", "2026-10-20T04:37:00+05:30", plan.id]
    );

    expect(await getPlan(plan.id)).toMatchObject({
      createdAt: "2026-10-19T23:01:00.000Z",
      updatedAt: "2026-10-19T23:07:00.000Z",
    });
  });

  it("rejects archived counterparties when creating subscriptions", async () => {
    const plan = await createPlan();
    const counterpartyId = await seedCounterparty();
    required(
      await createPostgresCounterpartiesRepository(getDb(env)).archiveCounterparty({
        counterpartyId,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT.id,
      })
    );

    const res = await postSubscription(
      { planId: plan.id, counterpartyId, subscriberAddress: SUBSCRIBER },
      null
    );

    expect(res.status).toBe(404);
    expect(await errorOf(res)).toEqual({ code: "NOT_FOUND", message: "Counterparty not found" });
    expect(await storedSubscriptionCount()).toBe(0);
  });

  it("refuses a subscription for an archived plan", async () => {
    const plan = await createPlan();
    await updatePlan(plan.id, { status: "archived" });

    const res = await postSubscription(
      { planId: plan.id, counterpartyId: await seedCounterparty(), subscriberAddress: SUBSCRIBER },
      null
    );

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toEqual({
      code: "BAD_REQUEST",
      message: "Cannot create a subscription for an archived plan",
    });
    expect(await storedSubscriptionCount()).toBe(0);
  });

  it("refuses a second subscription for the same counterparty and plan", async () => {
    const plan = await createPlan();
    const first = await subscribe(plan.id);

    const res = await postSubscription(
      { planId: plan.id, counterpartyId: first.counterpartyId, subscriberAddress: RECEIVER },
      null
    );

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: "CONFLICT",
      message: "Counterparty already has a subscription for this plan",
    });
    expect(await storedSubscriptionCount()).toBe(1);
  });

  it("replays a subscription create with the same key and refuses the key with a different payload", async () => {
    const plan = await createPlan();
    const body = {
      planId: plan.id,
      counterpartyId: await seedCounterparty(),
      subscriberAddress: SUBSCRIBER,
    };

    const first = await postSubscription(body, "subscription-create-once");
    const replay = await postSubscription(body, "subscription-create-once");
    const changed = await postSubscription(
      { ...body, subscriberAddress: RECEIVER },
      "subscription-create-once"
    );

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
    expect(await replay.json()).toEqual(await first.json());
    expect(changed.status).toBe(422);
    expect((await errorOf(changed)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await storedSubscriptionCount()).toBe(1);
  });

  it("refuses a subscription paid from one of the organization's SDP wallets", async () => {
    const plan = await createPlan();
    const counterpartyId = await seedCounterparty();

    const refused = await postSubscription(
      { planId: plan.id, counterpartyId, subscriberAddress: OWNER },
      null
    );

    expect(refused.status).toBe(409);
    expect(await errorOf(refused)).toEqual(CUSTODY_SUBSCRIBER_REFUSAL);
    expect(await storedSubscriptionCount()).toBe(0);

    // The subscriber's address becomes one of the organization's SDP wallets after it subscribed:
    // its authorization and collection are refused too, and nothing is recorded.
    await activatePlan(plan.id);
    const created = successResponseSchema(paymentSubscriptionResponseSchema).parse(
      await (
        await postSubscription(
          { planId: plan.id, counterpartyId, subscriberAddress: SUBSCRIBER },
          null
        )
      ).json()
    ).data.subscription;
    await updateSeededWalletPublicKey(SUBSCRIBER);

    const authorizeRes = await send(
      "POST",
      `${SUBSCRIPTIONS}/${created.id}/authorize/build-unsigned-transaction`,
      {},
      null
    );
    await markAuthorized(created.id);
    const collectRes = await send(
      "POST",
      `${SUBSCRIPTIONS}/${created.id}/collect`,
      {},
      "collect-custody-subscriber"
    );

    expect(authorizeRes.status).toBe(409);
    expect(await errorOf(authorizeRes)).toEqual(CUSTODY_SUBSCRIBER_REFUSAL);
    expect(collectRes.status).toBe(409);
    expect(await errorOf(collectRes)).toEqual(CUSTODY_SUBSCRIBER_REFUSAL);
    expect(await getSubscription(created.id)).toMatchObject({
      subscriberTokenAccount: null,
      subscriptionAuthorityAddress: null,
      status: "active",
    });
  });

  it("creates a subscription awaiting authorization and builds the subscriber's authorization", async () => {
    const plan = await createPlan();
    await activatePlan(plan.id);
    const created = await subscribe(plan.id);
    expect(created).toMatchObject({
      planId: plan.id,
      subscriberAddress: SUBSCRIBER,
      subscriberTokenAccount: null,
      subscriptionPda: null,
      subscriptionAuthorityAddress: null,
      authorizationSignature: null,
      status: "pending_authorization",
      nextCollectionDueAt: null,
    });
    const build = () =>
      send("POST", `${SUBSCRIPTIONS}/${created.id}/authorize/build-unsigned-transaction`, {}, null);

    const res = await build();

    expect(res.status).toBe(201);
    const built = successResponseSchema(paymentSubscriptionPreparedTransactionResponseSchema).parse(
      await res.json()
    ).data;
    expect(built.preparedTransaction).toMatchObject({
      subscriptionId: created.id,
      operation: "authorize",
      status: "built",
      requiredSigners: [SUBSCRIBER, TEST_MOCK_FEE_PAYER],
      signature: null,
    });
    expect(decodePrepared({ serialized: built.preparedTransaction.transaction }).signers).toEqual(
      new Set([SUBSCRIBER, TEST_MOCK_FEE_PAYER])
    );
    // The addresses the authorization creates are recorded; the status waits for it to land.
    expect(await getSubscription(created.id)).toMatchObject({
      subscriptionPda: built.subscription.subscriptionPda,
      subscriptionAuthorityAddress: built.subscription.subscriptionAuthorityAddress,
      status: "pending_authorization",
    });

    // While its blockhash is live, building again answers the same transaction.
    const rebuilt = successResponseSchema(
      paymentSubscriptionPreparedTransactionResponseSchema
    ).parse(await (await build()).json()).data;
    expect(rebuilt.preparedTransaction.id).toBe(built.preparedTransaction.id);

    const submitPath = `${SUBSCRIPTIONS}/${created.id}/prepared-transactions/${built.preparedTransaction.id}/submit`;
    // Submit broadcasts, so it refuses a request without a key before reading it.
    const unkeyed = await send(
      "POST",
      submitPath,
      { signedTransaction: built.preparedTransaction.transaction },
      null
    );
    expect(unkeyed.status).toBe(400);
    expect((await errorOf(unkeyed)).code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    // The unsigned build itself is refused at submit: the subscriber's signature is missing.
    const submitRes = await send(
      "POST",
      submitPath,
      { signedTransaction: built.preparedTransaction.transaction },
      crypto.randomUUID()
    );
    expect(submitRes.status).toBe(400);
    expect((await errorOf(submitRes)).message).toBe(
      "signedTransaction is missing the subscriber's signature"
    );
    expect((await getSubscription(created.id)).status).toBe("pending_authorization");
  });

  it("returns UTC timestamps and includes subscriptions due at the cutoff instant", async () => {
    const plan = await createPlan();
    const due = await subscribe(plan.id);
    const future = await subscribe(plan.id);
    await getDb(env).execute(
      `UPDATE payment_subscriptions SET
         current_period_start_at = ?, next_collection_due_at = ?, cancel_at = ?,
         canceled_at = ?, created_at = ?, updated_at = ? WHERE id = ?`,
      [
        "2026-03-08 10:00:00",
        "2026-03-09T00:30:00+14:00",
        "2026-03-08T11:00:00Z",
        "2026-03-08T06:00:00.125-05:00",
        "2026-03-07T08:30:15Z",
        "2026-03-08 11:00:00.126456",
        due.id,
      ]
    );
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET next_collection_due_at = ? WHERE id = ?",
      ["2026-03-08T05:30:00.001-05:00", future.id]
    );

    const expected = {
      id: due.id,
      currentPeriodStartAt: "2026-03-08T10:00:00.000Z",
      nextCollectionDueAt: "2026-03-08T10:30:00.000Z",
      cancelAt: "2026-03-08T11:00:00.000Z",
      canceledAt: "2026-03-08T11:00:00.125Z",
      createdAt: "2026-03-07T08:30:15.000Z",
      updatedAt: "2026-03-08T11:00:00.126Z",
    };
    expect(await getSubscription(due.id)).toMatchObject(expected);

    const query = new URLSearchParams({ planId: plan.id, dueBefore: "2026-03-08T16:15:00+05:45" });
    const res = await get(`${SUBSCRIPTIONS}?${query}`);
    expect(res.status).toBe(200);
    const { data } = successResponseSchema(paymentSubscriptionListResponseSchema).parse(
      await res.json()
    );
    expect(data).toMatchObject({ subscriptions: [expected], total: 1 });
  });

  it("builds an authorization only for an active plan and a subscription awaiting authorization", async () => {
    const plan = await createPlan();
    const subscription = await subscribe(plan.id);
    const authorize = () =>
      send(
        "POST",
        `${SUBSCRIPTIONS}/${subscription.id}/authorize/build-unsigned-transaction`,
        {},
        null
      );

    const draftRes = await authorize();
    await activatePlan(plan.id);
    await markAuthorized(subscription.id);
    const activeRes = await authorize();

    expect(draftRes.status).toBe(409);
    expect(await errorOf(draftRes)).toEqual({
      code: "CONFLICT",
      message: "The subscription's plan must be active",
    });
    expect(activeRes.status).toBe(409);
    expect(await errorOf(activeRes)).toEqual({
      code: "CONFLICT",
      message: "Only a subscription pending authorization can be authorized",
    });
    expect(await getSubscription(subscription.id)).toMatchObject({
      subscriberTokenAccount: null,
      subscriptionAuthorityAddress: null,
      status: "active",
    });
  });

  it("builds the subscriber's resume only while canceling, and stops a subscription the merchant cancels", async () => {
    const plan = await createPlan();
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await markAuthorized(subscription.id);
    const resume = () =>
      send(
        "POST",
        `${SUBSCRIPTIONS}/${subscription.id}/resume/build-unsigned-transaction`,
        {},
        null
      );

    const activeResume = await resume();
    expect(activeResume.status).toBe(409);
    expect(await errorOf(activeResume)).toEqual({
      code: "CONFLICT",
      message: "Only a subscription that is canceling can be resumed",
    });

    // The merchant stops it: nothing collects from it again, and a repeat answers as it is.
    for (const attempt of ["first", "repeat"]) {
      const res = await send("POST", `${SUBSCRIPTIONS}/${subscription.id}/cancel`, {}, null);
      expect(res.status, attempt).toBe(200);
      expect(
        successResponseSchema(paymentSubscriptionResponseSchema).parse(await res.json()).data
          .subscription
      ).toMatchObject({ status: "canceled", nextCollectionDueAt: null });
    }
    const cancelBuild = await send(
      "POST",
      `${SUBSCRIPTIONS}/${subscription.id}/cancel/build-unsigned-transaction`,
      {},
      null
    );
    expect(cancelBuild.status).toBe(409);
    expect((await resume()).status).toBe(409);
  });

  it("collects only under an Idempotency-Key, takes no fields, and refuses a period not yet due or a plan no longer active", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await updatePlan(plan.id, { pullerWalletId: await seedPullerWallet() });
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await markAuthorized(subscription.id);
    const collect = (body: Record<string, unknown>, key: string | null) =>
      send("POST", `${SUBSCRIPTIONS}/${subscription.id}/collect`, body, key);

    const unkeyed = await collect({}, null);
    const amountOverride = await collect({ amount: "10.50" }, "collect-amount-override");
    await getDb(env)
      .prepare("UPDATE payment_subscriptions SET next_collection_due_at = ? WHERE id = ?")
      .bind(new Date(Date.now() + 3_600_000).toISOString(), subscription.id)
      .run();
    const notDue = await collect({}, "collect-not-due");

    expect(unkeyed.status).toBe(400);
    expect(amountOverride.status).toBe(400);
    expect(notDue.status).toBe(409);
    expect((await errorOf(notDue)).message).toContain("no collection due");

    await updatePlan(plan.id, { status: "archived" });
    const archived = await collect({}, "collect-archived-plan");
    expect(archived.status).toBe(409);
    const attempts = await createPostgresPaymentSubscriptionsRepository(
      getDb(env)
    ).listCollectionAttempts({
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT.id,
      subscriptionId: subscription.id,
      limit: 10,
      offset: 0,
    });
    expect(attempts.total).toBe(0);

    // Unpause answers a subscription that is not paused as it is.
    const unpause = await send("POST", `${SUBSCRIPTIONS}/${subscription.id}/unpause`, {}, null);
    expect(unpause.status).toBe(200);
  });

  it("refuses collect by a selected-wallet key outside the plan's collector wallet, writing nothing", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await markAuthorized(subscription.id);
    await seedCachedKey({ walletScope: "selected", walletIds: [] });

    const res = await send(
      "POST",
      `${SUBSCRIPTIONS}/${subscription.id}/collect`,
      {},
      "collect-out-of-scope"
    );

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "FORBIDDEN", details: { reason: "wallet_out_of_scope" } },
    });
    const attempts = await createPostgresPaymentSubscriptionsRepository(
      getDb(env)
    ).listCollectionAttempts({
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT.id,
      subscriptionId: subscription.id,
      limit: 10,
      offset: 0,
    });
    expect(attempts.total).toBe(0);
  });

  it("refuses unpause by a selected-wallet key outside the plan's collector wallet", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await markAuthorized(subscription.id);
    await seedCachedKey({ walletScope: "selected", walletIds: [] });

    const res = await send("POST", `${SUBSCRIPTIONS}/${subscription.id}/unpause`, {}, null);

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "FORBIDDEN", details: { reason: "wallet_out_of_scope" } },
    });
  });

  it("unpauses a subscription with a pending cancel to canceling, and answers a retry as it is", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await markAuthorized(subscription.id);
    await getDb(env)
      .prepare(
        "UPDATE payment_subscriptions SET status = 'paused', paused_reason = 'failed_attempts', cancel_at = ? WHERE id = ?"
      )
      .bind(new Date(Date.now() + 86_400_000).toISOString(), subscription.id)
      .run();
    const unpause = () => send("POST", `${SUBSCRIPTIONS}/${subscription.id}/unpause`, {}, null);

    const first = await unpause();
    const retry = await unpause();

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect((await getSubscription(subscription.id)).status).toBe("canceling");
  });

  it("refuses unpause by a key that may only read subscriptions", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await activatePlan(plan.id);
    const subscription = await subscribe(plan.id);
    await seedCachedKey({ grants: ["subscriptions.read"] });

    const res = await send("POST", `${SUBSCRIPTIONS}/${subscription.id}/unpause`, {}, null);

    expect(res.status).toBe(403);
  });

  it("refuses activation by a selected-wallet key outside the plan's owner or collector wallet", async () => {
    const plan = await createPlan({ destination: { type: "wallet", walletId: TEST_WALLET_ID } });
    await seedCachedKey({ walletScope: "selected", walletIds: [] });

    const res = await send("POST", `${PLANS}/${plan.id}/activate`, {}, "activate-out-of-scope");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "FORBIDDEN", details: { reason: "wallet_out_of_scope" } },
    });
    expect((await getPlan(plan.id)).status).toBe("draft");
  });

  it("answers 404 for another project's plans and subscriptions and lists none of them", async () => {
    const plan = await createPlan();
    const subscription = await subscribe(plan.id);
    await rehomeTestApiKeyToProduction();

    const reads = [
      await get(`${PLANS}/${plan.id}`),
      await get(`${SUBSCRIPTIONS}/${subscription.id}`),
      await get(`${SUBSCRIPTIONS}/${subscription.id}/collection-attempts`),
      await send(
        "POST",
        `${SUBSCRIPTIONS}/${subscription.id}/cancel/build-unsigned-transaction`,
        {},
        null
      ),
      await postSubscription(
        {
          planId: plan.id,
          counterpartyId: subscription.counterpartyId,
          subscriberAddress: SUBSCRIBER,
        },
        null
      ),
    ];
    const plans = successResponseSchema(paymentSubscriptionPlanListResponseSchema).parse(
      await (await get(PLANS)).json()
    );
    const subscriptions = successResponseSchema(paymentSubscriptionListResponseSchema).parse(
      await (await get(SUBSCRIPTIONS)).json()
    );

    expect(reads.map((res) => res.status)).toEqual([404, 404, 404, 404, 404]);
    expect(plans.data).toMatchObject({ subscriptionPlans: [], total: 0 });
    expect(subscriptions.data).toMatchObject({ subscriptions: [], total: 0 });
    expect(await storedSubscriptionCount()).toBe(1);
  });
});

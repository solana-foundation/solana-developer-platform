import type {
  PaymentRecurringPaymentStatus,
  PaymentSubscriptionCollectionAttemptStatus,
  PaymentSubscriptionStatus,
} from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { listSubscriptionsQuerySchema } from "@/routes/payments/subscriptions/schemas";
import { TEST_ORG } from "@/test/fixtures/organizations";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import {
  type SubscriptionAuthorityTenant,
  seedAuthoritySubscription,
  seedRecurringPaymentUpdateAttempt,
  seedSubscriptionAuthorityTenant,
} from "@/test/helpers/subscription-authorities";
import { seedTestDatabase } from "@/test/mocks/db";
import type {
  ListPaymentSubscriptionCollectionAttemptsResult,
  ListRecurringPaymentCollectionAttemptsInput,
  PaymentSubscriptionsRepository,
} from "./payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "./payment-subscriptions.repository.postgres";

const PROJECT_ID = "prj_collection_history_test";
const ALL_ATTEMPTS = ["psca_history_3", "psca_history_2", "psca_history_1"];

describe("PaymentSubscriptionsRepository.listSubscriptions (postgres)", () => {
  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  it("includes the cutoff instant in every stored format and counts only matching subscriptions", async () => {
    const projectId = "prj_subscriptions_due_before";
    const tenant = await seedSubscriptionAuthorityTenant({
      projectId,
      custodyWalletId: "cwlt_subscriptions_due_before",
      providerWalletId: "wallet_subscriptions_due_before",
      walletAddress: TEST_SOLANA_ADDRESSES.wallet1,
    });
    const db = getDb(env);
    const repo = createPostgresPaymentSubscriptionsRepository(db);
    const cases = [
      { dueAt: "2026-03-08T10:29:59.999Z", matches: true },
      { dueAt: "2026-03-08 10:30:00", matches: true },
      { dueAt: "2026-03-08T10:30:00Z", matches: true },
      { dueAt: "2026-03-09T00:30:00+14:00", matches: true },
      { dueAt: "2026-03-08T05:30:00.001-05:00", matches: false },
      { dueAt: "0000-invalid", matches: false },
      { dueAt: null, matches: false },
    ];
    const matchingIds: string[] = [];
    for (const [index, { dueAt, matches }] of cases.entries()) {
      const { subscriptionId } = await seedAuthoritySubscription(tenant, {
        authority: TEST_SOLANA_ADDRESSES.wallet2,
        tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        status: "active",
        changedAt: `2026-03-01T00:00:0${index}.000Z`,
        recurring: null,
      });
      await db.execute("UPDATE payment_subscriptions SET next_collection_due_at = ? WHERE id = ?", [
        dueAt,
        subscriptionId,
      ]);
      if (matches) matchingIds.unshift(subscriptionId);
    }

    const { dueBefore } = listSubscriptionsQuerySchema.parse({
      dueBefore: "2026-03-08T16:15:00+05:45",
    });
    const pages = await runWithTenantDatabaseIdentity({ organizationId: TEST_ORG.id }, () =>
      Promise.all(
        [0, 2, 4].map((offset) =>
          repo.listSubscriptions({
            organizationId: TEST_ORG.id,
            projectId,
            status: "active",
            dueBefore,
            limit: 2,
            offset,
          })
        )
      )
    );

    expect(pages.map((page) => page.rows.map((row) => row.id))).toEqual([
      matchingIds.slice(0, 2),
      matchingIds.slice(2),
      [],
    ]);
    expect(pages.map((page) => page.total)).toEqual([4, 4, 4]);
  });
});

describe("PaymentSubscriptionsRepository.listRecurringPaymentCollectionAttempts (postgres)", () => {
  let repo: PaymentSubscriptionsRepository;
  let tenant: SubscriptionAuthorityTenant;
  let recurringPaymentId: string;
  let replacedSubscriptionId: string;
  let currentSubscriptionId: string;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  function seedSchedule(
    status: PaymentSubscriptionStatus,
    recurring: { status: PaymentRecurringPaymentStatus } | null
  ) {
    return seedAuthoritySubscription(tenant, {
      authority: TEST_SOLANA_ADDRESSES.wallet2,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status,
      changedAt: "2026-01-01T00:00:00.000Z",
      recurring,
    });
  }

  async function seedAttempt(input: {
    id: string;
    projectId: string;
    subscriptionId: string;
    status: PaymentSubscriptionCollectionAttemptStatus;
    createdAt: string;
  }) {
    required(
      await repo.createCollectionAttempt({
        ...input,
        organizationId: TEST_ORG.id,
        transferId: null,
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        amount: "1",
        dueAt: input.createdAt,
        attemptedAt: input.createdAt,
        signature: null,
        error: null,
        metadata: { source: "automated", recurringPaymentId, initiatedByKeyId: null },
        updatedAt: input.createdAt,
      })
    );
  }

  function list(
    page: Omit<
      ListRecurringPaymentCollectionAttemptsInput,
      "organizationId" | "projectId" | "recurringPaymentId"
    >
  ) {
    return repo.listRecurringPaymentCollectionAttempts({
      organizationId: TEST_ORG.id,
      projectId: PROJECT_ID,
      recurringPaymentId,
      ...page,
    });
  }

  function attemptIds(result: ListPaymentSubscriptionCollectionAttemptsResult) {
    return result.rows.map((row) => row.id);
  }

  beforeEach(async () => {
    tenant = await seedSubscriptionAuthorityTenant({
      projectId: PROJECT_ID,
      custodyWalletId: "cwlt_collection_history_test",
      providerWalletId: "wallet_collection_history_test",
      walletAddress: TEST_SOLANA_ADDRESSES.wallet1,
    });
    repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
    const replaced = await seedSchedule("canceled", { status: "paused" });
    recurringPaymentId = required(replaced.recurringPaymentId);
    replacedSubscriptionId = replaced.subscriptionId;
    currentSubscriptionId = (await seedSchedule("active", null)).subscriptionId;
    await getDb(env).execute(
      "UPDATE payment_recurring_payments SET subscription_id = ? WHERE id = ?",
      [currentSubscriptionId, recurringPaymentId]
    );
    await seedRecurringPaymentUpdateAttempt(tenant, {
      id: "rpua_history_edit",
      recurringPaymentId,
      status: "confirmed",
      stage: "finalize",
      oldSubscriptionId: replacedSubscriptionId,
      newSubscriptionId: currentSubscriptionId,
    });
    for (const attempt of [
      {
        id: "psca_history_1",
        subscriptionId: replacedSubscriptionId,
        status: "confirmed",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "psca_history_2",
        subscriptionId: replacedSubscriptionId,
        status: "failed",
        createdAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "psca_history_3",
        subscriptionId: currentSubscriptionId,
        status: "confirmed",
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    ] as const) {
      await seedAttempt({ ...attempt, projectId: PROJECT_ID });
    }
  });

  it("lists the replaced and the current subscription's attempts newest first, id breaking ties", async () => {
    const result = await list({ limit: 20, offset: 0 });

    expect(result.rows.map((row) => [row.id, row.subscription_id])).toEqual([
      ["psca_history_3", currentSubscriptionId],
      ["psca_history_2", replacedSubscriptionId],
      ["psca_history_1", replacedSubscriptionId],
    ]);
    expect(result.total).toBe(3);
  });

  it("pages the history one row at a time without duplicates or gaps, at a constant total", async () => {
    const pages = await Promise.all([0, 1, 2, 3].map((offset) => list({ limit: 1, offset })));

    expect(pages.map(attemptIds)).toEqual([...ALL_ATTEMPTS.map((id) => [id]), []]);
    expect(pages.map((page) => page.total)).toEqual([3, 3, 3, 3]);
  });

  it("filters the whole history by status and counts only the matching attempts", async () => {
    const result = await list({ status: "confirmed", limit: 1, offset: 1 });

    expect(attemptIds(result)).toEqual(["psca_history_1"]);
    expect(result.total).toBe(2);
  });

  it("excludes another project's attempt on a subscription the payment had", async () => {
    await seedAttempt({
      id: "psca_history_other_project",
      projectId: `${PROJECT_ID}_production`,
      subscriptionId: replacedSubscriptionId,
      status: "confirmed",
      createdAt: "2026-01-03T00:00:00.000Z",
    });

    const result = await list({ limit: 20, offset: 0 });

    expect(attemptIds(result)).toEqual(ALL_ATTEMPTS);
    expect(result.total).toBe(3);
  });

  it("excludes the attempts of a subscription another payment's edit replaced", async () => {
    const sibling = await seedSchedule("canceled", { status: "paused" });
    await seedRecurringPaymentUpdateAttempt(tenant, {
      id: "rpua_history_sibling_edit",
      recurringPaymentId: required(sibling.recurringPaymentId),
      status: "confirmed",
      stage: "finalize",
      oldSubscriptionId: sibling.subscriptionId,
      newSubscriptionId: null,
    });
    await seedAttempt({
      id: "psca_history_sibling",
      projectId: PROJECT_ID,
      subscriptionId: sibling.subscriptionId,
      status: "confirmed",
      createdAt: "2026-01-03T00:00:00.000Z",
    });

    const result = await list({ limit: 20, offset: 0 });

    expect(attemptIds(result)).toEqual(ALL_ATTEMPTS);
    expect(result.total).toBe(3);
  });
});

describe("PaymentSubscriptionsRepository direct plans (postgres)", () => {
  const PLAN_PROJECT_ID = "prj_direct_plan_test";
  let repo: PaymentSubscriptionsRepository;
  let tenant: SubscriptionAuthorityTenant;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    tenant = await seedSubscriptionAuthorityTenant({
      projectId: PLAN_PROJECT_ID,
      custodyWalletId: "cwlt_direct_plan_test",
      providerWalletId: "wallet_direct_plan_test",
      walletAddress: "Owner11111111111111111111111111111111111",
    });
    repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
  });

  async function seedDraft(id: string) {
    const now = "2026-11-17T00:00:00.000Z";
    return required(
      await repo.createPlan({
        recurringOwned: false,
        id,
        organizationId: TEST_ORG.id,
        projectId: PLAN_PROJECT_ID,
        ownerWalletId: "wallet_direct_plan_test",
        ownerAddress: "Owner11111111111111111111111111111111111",
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        amount: "1",
        periodHours: 24,
        programPlanId: `${Date.now()}${id.length}`,
        planPda: null,
        destinationAddress: "Destination111111111111111111111111111111",
        destinationCounterpartyAccountId: tenant.counterpartyAccountId,
        destinationWalletId: null,
        pullerWalletId: null,
        pullerAddress: null,
        metadataUri: null,
        status: "draft",
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      })
    );
  }

  const key = (planId: string) => ({
    planId,
    organizationId: TEST_ORG.id,
    projectId: PLAN_PROJECT_ID,
  });

  it("claims a draft into activating one activation at a time, until its claim goes stale", async () => {
    const draft = await seedDraft("psp_direct_claim");
    const first = "2026-12-07T12:00:00.000Z";
    const claimed = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_claim"),
        expectedUpdatedAt: draft.updated_at,
        claimedAt: first,
        staleBefore: "2026-12-07T11:45:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    expect(claimed).toMatchObject({ status: "activating", activation_claimed_at: first });
    // A second activation inside the claim's window takes nothing.
    expect(
      await repo.claimPlanActivation({
        ...key("psp_direct_claim"),
        expectedUpdatedAt: claimed.updated_at,
        claimedAt: "2026-12-07T12:01:00.000Z",
        staleBefore: "2026-12-07T11:46:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    ).toBeNull();
    // Only the holder frees it.
    expect(
      await repo.releasePlanActivationClaim({
        ...key("psp_direct_claim"),
        claimedAt: "2026-12-07T12:01:00.000Z",
      })
    ).toBeNull();
    // Past the window it is taken over, and a send saved under the old claim matches nothing.
    const takenOver = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_claim"),
        expectedUpdatedAt: claimed.updated_at,
        claimedAt: "2026-12-07T12:20:00.000Z",
        staleBefore: "2026-12-07T12:05:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    expect(takenOver).toMatchObject({ status: "activating" });
    expect(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_claim"),
        signature: "sig_late",
        lastValidBlockHeight: "150",
        claimedAt: first,
        expectedUpdatedAt: takenOver.updated_at,
        updatedAt: new Date().toISOString(),
      })
    ).toBeNull();
    expect(
      await repo.releasePlanActivationClaim({
        ...key("psp_direct_claim"),
        claimedAt: "2026-12-07T12:20:00.000Z",
      })
    ).toMatchObject({ status: "draft", activation_claimed_at: null });
  });

  it("archives an activating plan only once its activation settles", async () => {
    const draft = await seedDraft("psp_direct_archive_claim");
    const claimedAt = "2026-12-07T12:00:00.000Z";
    const claimed = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_archive_claim"),
        expectedUpdatedAt: draft.updated_at,
        claimedAt,
        staleBefore: "2026-12-07T11:45:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    const archive = () =>
      repo.archivePlan({
        ...key("psp_direct_archive_claim"),
        updatedAt: "2026-12-07T12:30:00.000Z",
      });
    // A claim holds the plan however old: the reconciler settles a stale one.
    expect(await archive()).toBeNull();
    const saved = required(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_archive_claim"),
        signature: "sig_archive",
        lastValidBlockHeight: "150",
        claimedAt,
        expectedUpdatedAt: claimed.updated_at,
        updatedAt: "2026-12-07T12:01:00.000Z",
      })
    );
    expect(saved).toMatchObject({ status: "activation_sent" });
    expect(await archive()).toBeNull();
    // A saved send is never released as a bare claim: it may still land.
    expect(
      await repo.releasePlanActivationClaim({ ...key("psp_direct_archive_claim"), claimedAt })
    ).toBeNull();
    await repo.clearPlanActivationSend({
      ...key("psp_direct_archive_claim"),
      signature: "sig_archive",
      updatedAt: saved.updated_at,
    });
    expect(await archive()).toMatchObject({ status: "archived" });
  });

  it("saves one activation send at a time and clears only that one", async () => {
    const seeded = await seedDraft("psp_direct_send");
    const claimedAt = new Date().toISOString();
    const draft = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_send"),
        expectedUpdatedAt: seeded.updated_at,
        claimedAt,
        staleBefore: "2026-11-16T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    const updatedAt = new Date().toISOString();
    // A send built from an older version of the row (a PATCH landed since) saves nothing.
    expect(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_send"),
        signature: "sig_stale",
        lastValidBlockHeight: "149",
        claimedAt,
        expectedUpdatedAt: "2026-11-16T00:00:00.000Z",
        updatedAt,
      })
    ).toBeNull();
    const saved = required(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_send"),
        signature: "sig_one",
        lastValidBlockHeight: "150",
        claimedAt,
        expectedUpdatedAt: draft.updated_at,
        updatedAt,
      })
    );
    expect(saved).toMatchObject({
      status: "activation_sent",
      activation_signature: "sig_one",
      activation_last_valid_block_height: "150",
      // The claim stays as evidence for the reconciler.
      activation_claimed_at: claimedAt,
      destination_counterparty_account_id: tenant.counterpartyAccountId,
    });
    expect(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_send"),
        signature: "sig_two",
        lastValidBlockHeight: "151",
        claimedAt,
        expectedUpdatedAt: saved.updated_at,
        updatedAt,
      })
    ).toBeNull();
    // A saved send holds the plan: no claim takes it over, however stale.
    expect(
      await repo.claimPlanActivation({
        ...key("psp_direct_send"),
        expectedUpdatedAt: saved.updated_at,
        claimedAt: new Date().toISOString(),
        staleBefore: "2999-01-01T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    ).toBeNull();
    // A send in flight fixed the plan's terms.
    expect(
      await repo.updateDraftPlan({ ...key("psp_direct_send"), metadataUri: "x", updatedAt })
    ).toBeNull();
    expect(
      await repo.clearPlanActivationSend({
        ...key("psp_direct_send"),
        signature: "sig_two",
        updatedAt,
      })
    ).toBeNull();
    expect(
      await repo.clearPlanActivationSend({
        ...key("psp_direct_send"),
        signature: "sig_one",
        updatedAt,
      })
    ).toMatchObject({ status: "draft", activation_signature: null, activation_claimed_at: null });
  });

  it("activates an activating plan, or a draft already on chain, once", async () => {
    const seeded = await seedDraft("psp_direct_activating");
    const claimed = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_activating"),
        expectedUpdatedAt: seeded.updated_at,
        claimedAt: new Date().toISOString(),
        staleBefore: "2026-11-16T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    // The claim saves the collector the activation resolved.
    expect(claimed.puller_custody_wallet_id).toBe("cwlt_test");
    expect(
      await repo.markPlanActive({
        ...key("psp_direct_activating"),
        expectedUpdatedAt: claimed.updated_at,
        planPda: "PlanPda2222222222222222222222222222222222",
        programPlanCreatedAt: "1770000000",
        pullerCustodyWalletId: "cwlt_test",
        activatedAt: new Date().toISOString(),
      })
    ).toMatchObject({ status: "active" });

    const draft = await seedDraft("psp_direct_active");
    const activatedAt = new Date().toISOString();
    expect(
      await repo.markPlanActive({
        ...key("psp_direct_active"),
        expectedUpdatedAt: "2026-11-16T00:00:00.000Z",
        planPda: "PlanPda1111111111111111111111111111111111",
        programPlanCreatedAt: "1770000000",
        pullerCustodyWalletId: "cwlt_test",
        activatedAt,
      })
    ).toBeNull();
    const active = required(
      await repo.markPlanActive({
        ...key("psp_direct_active"),
        expectedUpdatedAt: draft.updated_at,
        planPda: "PlanPda1111111111111111111111111111111111",
        programPlanCreatedAt: "1770000000",
        pullerCustodyWalletId: "cwlt_test",
        activatedAt,
      })
    );
    expect(active).toMatchObject({ status: "active", activated_at: activatedAt });
    expect(
      await repo.markPlanActive({
        ...key("psp_direct_active"),
        expectedUpdatedAt: active.updated_at,
        planPda: "PlanPda1111111111111111111111111111111111",
        programPlanCreatedAt: "1770000000",
        pullerCustodyWalletId: "cwlt_test",
        activatedAt,
      })
    ).toBeNull();
    expect(
      await repo.updateDraftPlan({
        ...key("psp_direct_active"),
        metadataUri: "x",
        updatedAt: activatedAt,
      })
    ).toBeNull();
    expect(
      await repo.archivePlan({ ...key("psp_direct_active"), updatedAt: activatedAt })
    ).toMatchObject({ status: "archived" });
    expect(
      await repo.archivePlan({ ...key("psp_direct_active"), updatedAt: activatedAt })
    ).toBeNull();
  });

  it("moves a plan's status only along its table, rewriting the current one", async () => {
    await seedDraft("psp_direct_update_status");
    const write = (status: "draft" | "active" | "archived") =>
      repo.updatePlan({
        ...key("psp_direct_update_status"),
        status,
        updatedAt: new Date().toISOString(),
      });
    // Not a move the table lists: the row stays a draft.
    expect(
      await repo.updatePlan({
        ...key("psp_direct_update_status"),
        status: "activation_sent",
        updatedAt: new Date().toISOString(),
      })
    ).toBeNull();
    expect(await write("active")).toMatchObject({ status: "active" });
    // A retried activation rewrites `active`.
    expect(await write("active")).toMatchObject({ status: "active" });
    expect(await write("draft")).toBeNull();
    expect(await write("archived")).toMatchObject({ status: "archived" });
    // Nothing turns an archived plan active again, and a refused write changes no field.
    expect(
      await repo.updatePlan({
        ...key("psp_direct_update_status"),
        planPda: "PlanPda3333333333333333333333333333333333",
        status: "active",
        updatedAt: new Date().toISOString(),
      })
    ).toBeNull();
    expect(await repo.getPlanById(key("psp_direct_update_status"))).toMatchObject({
      status: "archived",
      plan_pda: null,
    });
    // A write naming no status is not a move.
    expect(
      await repo.updatePlan({
        ...key("psp_direct_update_status"),
        metadataUri: "https://example.com/plan.json",
        updatedAt: new Date().toISOString(),
      })
    ).toMatchObject({ status: "archived", metadata_uri: "https://example.com/plan.json" });
  });

  it("lists only plans whose activating claim went stale", async () => {
    const environment = required(
      await getDb(env)
        .prepare("SELECT environment FROM projects WHERE id = ?")
        .bind(PLAN_PROJECT_ID)
        .first<{ environment: string }>()
    ).environment;
    for (const [id, claimedAt] of [
      ["psp_direct_stale", "2026-12-07T11:00:00.000Z"],
      ["psp_direct_fresh", "2026-12-07T12:10:00.000Z"],
    ] as const) {
      const draft = await seedDraft(id);
      await repo.claimPlanActivation({
        ...key(id),
        expectedUpdatedAt: draft.updated_at,
        claimedAt,
        staleBefore: "2026-11-16T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      });
    }
    const sentDraft = await seedDraft("psp_direct_stale_sent");
    const sentClaimedAt = "2026-12-07T11:30:00.000Z";
    const sentClaim = required(
      await repo.claimPlanActivation({
        ...key("psp_direct_stale_sent"),
        expectedUpdatedAt: sentDraft.updated_at,
        claimedAt: sentClaimedAt,
        staleBefore: "2026-11-16T00:00:00.000Z",
        pullerCustodyWalletId: "cwlt_test",
      })
    );
    required(
      await repo.recordPlanActivationSend({
        ...key("psp_direct_stale_sent"),
        signature: "sig_stale_sent",
        lastValidBlockHeight: "150",
        claimedAt: sentClaimedAt,
        expectedUpdatedAt: sentClaim.updated_at,
        updatedAt: "2026-12-07T11:31:00.000Z",
      })
    );
    await seedDraft("psp_direct_idle");
    const stale = await repo.listStaleActivatingPlans({
      environment,
      claimedBefore: "2026-12-07T12:00:00.000Z",
      limit: 10,
    });
    expect(stale.map((plan) => [plan.id, plan.status])).toEqual([
      ["psp_direct_stale", "activating"],
      ["psp_direct_stale_sent", "activation_sent"],
    ]);

    const before = required(stale.find((plan) => plan.id === "psp_direct_stale"));
    await repo.markPlanActivationRecoveryChecked({
      ...key("psp_direct_stale"),
      checkedAt: "2026-12-07T12:30:00.000Z",
    });
    const rotated = await repo.listStaleActivatingPlans({
      environment,
      claimedBefore: "2026-12-07T12:00:00.000Z",
      limit: 10,
    });
    expect(rotated.map((plan) => plan.id)).toEqual(["psp_direct_stale_sent", "psp_direct_stale"]);
    const after = required(rotated.find((plan) => plan.id === "psp_direct_stale"));
    expect(after.activation_claimed_at).toBe(before.activation_claimed_at);
    expect(after.updated_at).toBe(before.updated_at);
  });

  it("changes and clears a draft's destination as one unit", async () => {
    await seedDraft("psp_direct_destination");
    const updatedAt = new Date().toISOString();
    expect(
      await repo.updateDraftPlan({
        ...key("psp_direct_destination"),
        destination: {
          address: "Wallet1111111111111111111111111111111111",
          counterpartyAccountId: null,
          walletId: "wallet_direct_plan_test",
        },
        updatedAt,
      })
    ).toMatchObject({
      destination_address: "Wallet1111111111111111111111111111111111",
      destination_counterparty_account_id: null,
      destination_wallet_id: "wallet_direct_plan_test",
    });
    expect(
      await repo.updateDraftPlan({ ...key("psp_direct_destination"), destination: null, updatedAt })
    ).toMatchObject({
      destination_address: null,
      destination_counterparty_account_id: null,
      destination_wallet_id: null,
    });
  });

  it("writes nothing to a plan a recurring payment uses", async () => {
    const seeded = await seedAuthoritySubscription(tenant, {
      authority: "Authority1111111111111111111111111111111",
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: "2026-01-01T00:00:00.000Z",
      recurring: { status: "canceled" },
    });
    const planRow = required(
      await getDb(env)
        .prepare("SELECT plan_id FROM payment_subscriptions WHERE id = ?")
        .bind(seeded.subscriptionId)
        .first<{ plan_id: string }>()
    );
    await getDb(env).execute("UPDATE payment_recurring_payments SET plan_id = ? WHERE id = ?", [
      planRow.plan_id,
      required(seeded.recurringPaymentId),
    ]);
    const updatedAt = new Date().toISOString();
    expect(await repo.isRecurringPaymentPlan(key(planRow.plan_id))).toBe(true);
    expect(await repo.archivePlan({ ...key(planRow.plan_id), updatedAt })).toBeNull();
    expect(
      await repo.updateDraftPlan({ ...key(planRow.plan_id), metadataUri: "x", updatedAt })
    ).toBeNull();
  });
});

describe("PaymentSubscriptionsRepository direct collections (postgres)", () => {
  const COLLECTION_PROJECT_ID = "prj_direct_collection_test";
  const DUE = "2026-12-01T00:00:00.000Z";
  let repo: PaymentSubscriptionsRepository;
  let tenant: SubscriptionAuthorityTenant;
  let environment: string;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    tenant = await seedSubscriptionAuthorityTenant({
      projectId: COLLECTION_PROJECT_ID,
      custodyWalletId: "cwlt_direct_collection_test",
      providerWalletId: "wallet_direct_collection_test",
      walletAddress: TEST_SOLANA_ADDRESSES.wallet1,
    });
    repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
    environment = required(
      await getDb(env)
        .prepare("SELECT environment FROM projects WHERE id = ?")
        .bind(COLLECTION_PROJECT_ID)
        .first<{ environment: string }>()
    ).environment;
  });

  /** An active direct subscription due at DUE, on a plan with a collector wallet. */
  async function seedDirect(): Promise<string> {
    const { subscriptionId } = await seedAuthoritySubscription(tenant, {
      authority: TEST_SOLANA_ADDRESSES.wallet2,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "active",
      changedAt: "2026-11-01T00:00:00.000Z",
      recurring: null,
    });
    await getDb(env).execute(
      // A direct plan pays a live destination: the saved send's guard checks it.
      `UPDATE payment_subscription_plans
          SET puller_custody_wallet_id = ?, destination_counterparty_account_id = ?,
              puller_address = (SELECT public_key FROM custody_wallets WHERE id = ?),
              destination_address = (
                SELECT COALESCE(address, details ->> 'address')
                  FROM counterparty_accounts WHERE id = ?)
        WHERE id = (SELECT plan_id FROM payment_subscriptions WHERE id = ?)`,
      [
        tenant.custodyWalletId,
        tenant.counterpartyAccountId,
        tenant.custodyWalletId,
        tenant.counterpartyAccountId,
        subscriptionId,
      ]
    );
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET next_collection_due_at = ? WHERE id = ?",
      [DUE, subscriptionId]
    );
    return subscriptionId;
  }

  async function seedDirectAttempt(input: {
    id: string;
    subscriptionId: string;
    status: PaymentSubscriptionCollectionAttemptStatus;
    updatedAt: string;
    dueAt?: string;
  }) {
    return required(
      await repo.createCollectionAttempt({
        id: input.id,
        organizationId: TEST_ORG.id,
        projectId: COLLECTION_PROJECT_ID,
        subscriptionId: input.subscriptionId,
        transferId: null,
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        amount: "1",
        dueAt: input.dueAt ?? DUE,
        attemptedAt: input.updatedAt,
        status: input.status,
        signature: null,
        error: null,
        metadata: { source: "automated", direct: true, initiatedByKeyId: null },
        createdAt: input.updatedAt,
        updatedAt: input.updatedAt,
      })
    );
  }

  const attemptKey = (attemptId: string) => ({
    attemptId,
    organizationId: TEST_ORG.id,
    projectId: COLLECTION_PROJECT_ID,
  });

  it("records a refused period as skipped from processing, and nothing leaves a settled attempt", async () => {
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_skip",
      subscriptionId,
      status: "processing",
      updatedAt: DUE,
    });
    const updatedAt = new Date().toISOString();
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_skip"),
        status: "skipped",
        error: "refused",
        updatedAt,
      })
    ).toMatchObject({ status: "skipped", error: "refused" });
    for (const status of ["processing", "confirmed", "failed"] as const) {
      expect(
        await repo.updateCollectionAttempt({ ...attemptKey("psca_direct_skip"), status, updatedAt })
      ).toBeNull();
    }
  });

  it("moves an attempt to the period the chain charged, unless another live attempt holds it", async () => {
    const NEXT = "2026-12-01T01:00:00.000Z";
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_move",
      subscriptionId,
      status: "processing",
      updatedAt: DUE,
    });
    const updatedAt = new Date().toISOString();
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_move"),
        status: "confirmed",
        dueAt: NEXT,
        updatedAt,
      })
    ).toMatchObject({ status: "confirmed", due_at: NEXT });

    const held = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_held_due",
      subscriptionId: held,
      status: "processing",
      updatedAt: DUE,
    });
    await seedDirectAttempt({
      id: "psca_direct_held_next",
      subscriptionId: held,
      status: "confirmed",
      updatedAt: DUE,
      dueAt: NEXT,
    });
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_held_due"),
        status: "confirmed",
        dueAt: NEXT,
        updatedAt,
      })
    ).toBeNull();
    expect(
      await repo.getCollectionAttemptByDue({
        organizationId: TEST_ORG.id,
        projectId: COLLECTION_PROJECT_ID,
        subscriptionId: held,
        dueAt: DUE,
      })
    ).toMatchObject({ id: "psca_direct_held_due", status: "processing" });
    // A failed attempt in that period holds nothing.
    await getDb(env).execute(
      "UPDATE payment_subscription_collection_attempts SET status = 'failed' WHERE id = ?",
      ["psca_direct_held_next"]
    );
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_held_due"),
        status: "confirmed",
        dueAt: NEXT,
        updatedAt,
      })
    ).toMatchObject({ status: "confirmed", due_at: NEXT });
  });

  /** Saves a send on a seeded `processing` attempt, moving it `sent`. */
  async function recordSend(attemptId: string, subscriptionId: string, signature: string) {
    return repo.recordDirectCollectionSend({
      ...attemptKey(attemptId),
      subscriptionId,
      signature,
      lastValidBlockHeight: "150",
      updatedAt: new Date().toISOString(),
    });
  }

  it("moves processing to sent with the send's signature and blockhash expiry, once", async () => {
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_send",
      subscriptionId,
      status: "processing",
      updatedAt: DUE,
    });
    expect(await recordSend("psca_direct_send", subscriptionId, "sig_direct_send")).toMatchObject({
      status: "sent",
      signature: "sig_direct_send",
      last_valid_block_height: "150",
    });
    // Only a `processing` attempt saves a send: a second one matches nothing.
    expect(await recordSend("psca_direct_send", subscriptionId, "sig_direct_other")).toBeNull();
  });

  it("clears a refused send back to processing, and refuses an unlisted move", async () => {
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_clear",
      subscriptionId,
      status: "processing",
      updatedAt: DUE,
    });
    required(await recordSend("psca_direct_clear", subscriptionId, "sig_direct_clear"));
    const updatedAt = new Date().toISOString();
    await expect(
      repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_clear"),
        status: "skipped",
        expectedStatus: "sent",
        updatedAt,
      })
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    // A sent attempt is never skipped: the period may already be paid.
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_clear"),
        status: "skipped",
        updatedAt,
      })
    ).toBeNull();
    // A clear names the status it read, so one that moved on matches nothing.
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_clear"),
        status: "processing",
        expectedStatus: "pending",
        signature: null,
        updatedAt,
      })
    ).toBeNull();
    expect(
      await repo.updateCollectionAttempt({
        ...attemptKey("psca_direct_clear"),
        status: "processing",
        expectedStatus: "sent",
        signature: null,
        lastValidBlockHeight: null,
        updatedAt,
      })
    ).toMatchObject({ status: "processing", signature: null, last_valid_block_height: null });
  });

  it("settles a sent attempt confirmed or failed", async () => {
    const subscriptionId = await seedDirect();
    for (const [id, status, dueAt] of [
      ["psca_direct_sent_confirmed", "confirmed", DUE],
      ["psca_direct_sent_failed", "failed", "2026-12-01T01:00:00.000Z"],
    ] as const) {
      await seedDirectAttempt({ id, subscriptionId, status: "processing", updatedAt: DUE, dueAt });
      required(await recordSend(id, subscriptionId, `sig_${id}`));
      expect(
        await repo.updateCollectionAttempt({
          ...attemptKey(id),
          status,
          updatedAt: new Date().toISOString(),
        })
      ).toMatchObject({ status, signature: `sig_${id}` });
    }
  });

  it("refuses a second live attempt for a period or a key while one is sent", async () => {
    const subscriptionId = await seedDirect();
    const create = (id: string, dueAt: string, idempotencyKey: string | null) =>
      repo.createCollectionAttempt({
        id,
        organizationId: TEST_ORG.id,
        projectId: COLLECTION_PROJECT_ID,
        subscriptionId,
        transferId: null,
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        amount: "1",
        dueAt,
        attemptedAt: DUE,
        status: "processing",
        signature: null,
        error: null,
        // Recurring-shaped, so 0281's direct key index stays out of it: only 0282 and 0283 apply.
        metadata: { source: "manual", recurringPaymentId: "prp_live_sent", initiatedByKeyId: null },
        createdAt: DUE,
        updatedAt: DUE,
        idempotencyKey,
      });
    required(await create("psca_live_sent", DUE, "key_live_sent"));
    await getDb(env).execute(
      "UPDATE payment_subscription_collection_attempts SET status = 'sent', signature = ? WHERE id = ?",
      ["sig_live_sent", "psca_live_sent"]
    );
    expect(await create("psca_live_same_due", DUE, null)).toBeNull();
    expect(
      await create("psca_live_same_key", "2026-12-01T01:00:00.000Z", "key_live_sent")
    ).toBeNull();
  });

  it("offers recovery a stale in-flight attempt or a confirmed one holding the due period, and only those", async () => {
    const staleBefore = "2026-12-01T01:00:00.000Z";
    const stale = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_stale",
      subscriptionId: stale,
      status: "processing",
      updatedAt: "2026-12-01T00:30:00.000Z",
    });
    const staleSent = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_stale_sent",
      subscriptionId: staleSent,
      status: "processing",
      updatedAt: "2026-12-01T00:20:00.000Z",
    });
    required(await recordSend("psca_direct_stale_sent", staleSent, "sig_direct_stale_sent"));
    await getDb(env).execute(
      "UPDATE payment_subscription_collection_attempts SET updated_at = ? WHERE id = ?",
      ["2026-12-01T00:20:00.000Z", "psca_direct_stale_sent"]
    );
    const confirmed = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_confirmed",
      subscriptionId: confirmed,
      status: "confirmed",
      updatedAt: "2026-12-01T01:30:00.000Z",
    });
    const fresh = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_fresh",
      subscriptionId: fresh,
      status: "processing",
      updatedAt: "2026-12-01T01:30:00.000Z",
    });
    const failed = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_failed",
      subscriptionId: failed,
      status: "failed",
      updatedAt: "2026-12-01T00:30:00.000Z",
    });

    const recoverable = await repo.listRecoverableDirectCollections({
      environment,
      staleBefore,
      limit: 10,
    });
    expect(recoverable.map((row) => row.id)).toEqual([staleSent, stale, confirmed]);
    // The due list leaves every held period out, and offers the failed one once its backoff ends.
    const due = await repo.listDueDirectSubscriptions({
      environment,
      dueBefore: "2026-12-01T02:00:00.000Z",
      retryBefore: "2026-12-01T01:00:00.000Z",
      limit: 10,
    });
    expect(due.map((row) => row.id)).toEqual([failed]);
  });

  it("answers a direct collect's key with its attempt in any status, failed and skipped included", async () => {
    const subscriptionId = await seedDirect();
    const tenantKey = { organizationId: TEST_ORG.id, projectId: COLLECTION_PROJECT_ID };
    for (const [id, status] of [
      ["psca_key_failed", "failed"],
      ["psca_key_skipped", "skipped"],
    ] as const) {
      await seedDirectAttempt({ id, subscriptionId, status, updatedAt: DUE });
      expect(
        await repo.adoptCollectionAttemptIdempotencyKey({
          attemptId: id,
          ...tenantKey,
          idempotencyKey: `key_${id}`,
        })
      ).toBe(true);
      expect(
        await repo.findDirectCollectionAttemptByIdempotencyKey({
          ...tenantKey,
          idempotencyKey: `key_${id}`,
        })
      ).toMatchObject({ id, status });
      // The recurring lookup still leaves settled failures out.
      expect(
        await repo.findCollectionAttemptByIdempotencyKey({
          ...tenantKey,
          idempotencyKey: `key_${id}`,
        })
      ).toBeNull();
    }
  });

  it("saves a collection send only under the attempt's own subscription", async () => {
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_parent",
      subscriptionId,
      status: "processing",
      updatedAt: DUE,
    });
    const send = (parent: string) =>
      repo.recordDirectCollectionSend({
        attemptId: "psca_parent",
        organizationId: TEST_ORG.id,
        projectId: COLLECTION_PROJECT_ID,
        subscriptionId: parent,
        signature: "sig_parent",
        lastValidBlockHeight: "150",
        updatedAt: DUE,
      });
    expect(await send("psub_another")).toBeNull();
    expect(await send(subscriptionId)).toMatchObject({ signature: "sig_parent" });
  });

  it("lists a stale sent attempt once its subscription no longer holds the period", async () => {
    const subscriptionId = await seedDirect();
    await seedDirectAttempt({
      id: "psca_orphan",
      subscriptionId,
      status: "processing",
      updatedAt: "2026-12-01T00:10:00.000Z",
    });
    required(await recordSend("psca_orphan", subscriptionId, "sig_orphan"));
    await getDb(env).execute(
      "UPDATE payment_subscription_collection_attempts SET updated_at = ? WHERE id = ?",
      ["2026-12-01T00:10:00.000Z", "psca_orphan"]
    );
    const listOrphans = async () =>
      (
        await repo.listOrphanedDirectCollectionSends({
          environment,
          staleBefore: "2026-12-01T01:00:00.000Z",
          limit: 10,
        })
      ).map((row) => row.id);
    // Still the due period of a collectible subscription: held-period recovery owns it.
    expect(await listOrphans()).toEqual([]);
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET status = 'canceled', next_collection_due_at = NULL WHERE id = ?",
      [subscriptionId]
    );
    expect(await listOrphans()).toEqual(["psca_orphan"]);
  });

  it("leaves a subscription out of the due list while its collector wallet is unusable", async () => {
    const subscriptionId = await seedDirect();
    const listDue = async () =>
      (
        await repo.listDueDirectSubscriptions({
          environment,
          dueBefore: "2026-12-01T02:00:00.000Z",
          retryBefore: "2026-12-01T01:00:00.000Z",
          limit: 10,
        })
      ).map((row) => row.id);
    expect(await listDue()).toEqual([subscriptionId]);
    await getDb(env).execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
      tenant.custodyWalletId,
    ]);
    expect(await listDue()).toEqual([]);
  });

  it("reads stored due and attempt times as instants, whatever their precision or offset", async () => {
    const setDue = (subscriptionId: string, dueAt: string) =>
      getDb(env).execute(
        "UPDATE payment_subscriptions SET next_collection_due_at = ? WHERE id = ?",
        [dueAt, subscriptionId]
      );
    // Each equals the cutoff instant, though its text sorts after it.
    const secondPrecision = await seedDirect();
    await setDue(secondPrecision, "2026-12-01T00:00:00Z");
    const offset = await seedDirect();
    await setDue(offset, "2026-12-01T05:30:00+05:30");
    // An offset-free legacy value is UTC, one millisecond past the cutoff.
    const late = await seedDirect();
    await setDue(late, "2026-12-01 00:00:00.001");
    // A failed attempt stamped with an offset: its backoff ended at 00:45Z.
    const failed = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_failed_offset",
      subscriptionId: failed,
      status: "failed",
      updatedAt: "2026-12-01T06:15:00+05:30",
    });
    // An in-flight attempt stamped with an offset went stale at 00:30Z.
    const stale = await seedDirect();
    await seedDirectAttempt({
      id: "psca_direct_stale_offset",
      subscriptionId: stale,
      status: "processing",
      updatedAt: "2026-12-01T06:00:00+05:30",
    });

    const due = await repo.listDueDirectSubscriptions({
      environment,
      dueBefore: "2026-12-01T00:00:00.000Z",
      retryBefore: "2026-12-01T01:00:00.000Z",
      limit: 10,
    });
    expect(due.map((row) => row.id).sort()).toEqual([secondPrecision, offset, failed].sort());
    const recoverable = await repo.listRecoverableDirectCollections({
      environment,
      staleBefore: "2026-12-01T01:00:00.000Z",
      limit: 10,
    });
    expect(recoverable.map((row) => row.id)).toEqual([stale]);
  });

  it("leaves a deferred subscription out of the due list until its retry time", async () => {
    const subscriptionId = await seedDirect();
    const listDue = async (dueBefore: string) =>
      (
        await repo.listDueDirectSubscriptions({
          environment,
          dueBefore,
          retryBefore: "2026-12-01T01:00:00.000Z",
          limit: 10,
        })
      ).map((row) => row.id);
    const before = await getDb(env).queryOne<{ updated_at: string }>(
      "SELECT updated_at FROM payment_subscriptions WHERE id = ?",
      [subscriptionId]
    );
    await repo.deferDirectCollection({
      subscriptionId,
      organizationId: TEST_ORG.id,
      projectId: tenant.projectId,
      retryAt: "2026-12-01T02:30:00.000Z",
    });
    expect(await listDue("2026-12-01T02:00:00.000Z")).toEqual([]);
    expect(await listDue("2026-12-01T02:30:00.000Z")).toEqual([subscriptionId]);
    // A scheduling write: the subscription's public updated_at is unchanged.
    const after = await getDb(env).queryOne<{ updated_at: string }>(
      "SELECT updated_at FROM payment_subscriptions WHERE id = ?",
      [subscriptionId]
    );
    expect(after?.updated_at).toBe(before?.updated_at);
  });
});

describe("PaymentSubscriptionsRepository prepared transactions (postgres)", () => {
  const BUILD_PROJECT_ID = "prj_prepared_tx_test";
  let repo: PaymentSubscriptionsRepository;
  let tenant: SubscriptionAuthorityTenant;
  let subscriptionId: string;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    tenant = await seedSubscriptionAuthorityTenant({
      projectId: BUILD_PROJECT_ID,
      custodyWalletId: "cwlt_prepared_tx_test",
      providerWalletId: "wallet_prepared_tx_test",
      walletAddress: TEST_SOLANA_ADDRESSES.wallet1,
    });
    repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
    ({ subscriptionId } = await seedAuthoritySubscription(tenant, {
      authority: TEST_SOLANA_ADDRESSES.wallet3,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "active",
      changedAt: "2026-01-01T00:00:00.000Z",
      recurring: null,
    }));
  });

  const keyOf = (id: string) => ({
    id,
    organizationId: TEST_ORG.id,
    projectId: BUILD_PROJECT_ID,
    subscriptionId,
  });

  async function seedBuild(id: string) {
    return required(
      await repo.createPreparedTransaction({
        ...keyOf(id),
        operation: "cancel",
        subscriberAddress: TEST_SOLANA_ADDRESSES.wallet1,
        feePayer: TEST_SOLANA_ADDRESSES.wallet2,
        unsignedTransaction: "AA==",
        lastValidBlockHeight: "100",
        createdBy: null,
        initiatedByKeyId: null,
        createdAt: "2026-11-17T00:00:00.000Z",
      })
    );
  }

  it("saves an authorization build's address change and build together, or neither", async () => {
    const before = required(
      await repo.getSubscriptionById({
        subscriptionId,
        organizationId: TEST_ORG.id,
        projectId: BUILD_PROJECT_ID,
      })
    );
    const subscriptionUpdate = {
      subscriptionId,
      organizationId: TEST_ORG.id,
      projectId: BUILD_PROJECT_ID,
      subscriberTokenAccount: TEST_SOLANA_ADDRESSES.wallet2,
      expectedStatus: before.status,
      updatedAt: "2026-11-17T00:05:00.000Z",
    };
    const build = {
      ...keyOf("pspt_atomic"),
      operation: "authorize" as const,
      subscriberAddress: TEST_SOLANA_ADDRESSES.wallet1,
      feePayer: TEST_SOLANA_ADDRESSES.wallet2,
      unsignedTransaction: "AA==",
      lastValidBlockHeight: "100",
      createdBy: null,
      initiatedByKeyId: null,
      createdAt: "2026-11-17T00:05:00.000Z",
    };
    // The build's insert fails, so the address change rolls back with it.
    await expect(
      repo.saveAuthorizationBuild({
        subscriptionUpdate,
        preparedTransaction: { ...build, lastValidBlockHeight: "not-a-number" },
      })
    ).rejects.toThrow();
    expect(
      await repo.getSubscriptionById({
        subscriptionId,
        organizationId: TEST_ORG.id,
        projectId: BUILD_PROJECT_ID,
      })
    ).toMatchObject({ subscriber_token_account: before.subscriber_token_account });
    expect(await repo.getPreparedTransactionById(keyOf("pspt_atomic"))).toBeNull();

    const saved = required(
      await repo.saveAuthorizationBuild({ subscriptionUpdate, preparedTransaction: build })
    );
    expect(saved.subscription).toMatchObject({
      subscriber_token_account: TEST_SOLANA_ADDRESSES.wallet2,
    });
    expect(saved.transaction).toMatchObject({ id: "pspt_atomic", status: "built" });
  });

  it("lets one submit claim a build, frees a stale or released claim, and saves only under it", async () => {
    await seedBuild("pspt_claim");
    const first = "2026-11-17T00:01:00.000Z";
    const claimed = await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_claim"),
      claimedAt: first,
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    expect(claimed).toMatchObject({ status: "submitting", submitted_at: first });
    // A concurrent submit loses while the claim is fresh.
    expect(
      await repo.claimPreparedTransactionSubmission({
        ...keyOf("pspt_claim"),
        claimedAt: "2026-11-17T00:01:30.000Z",
        staleBefore: "2026-11-17T00:00:30.000Z",
      })
    ).toBeNull();
    const save = (claimedAt: string) =>
      repo.recordPreparedTransactionSubmission({
        ...keyOf("pspt_claim"),
        subscriptionMove: null,
        claimedAt,
        signedTransaction: "AQ==",
        signature: "sig_claim",
        requestId: null,
        submittedAt: "2026-11-17T00:02:00.000Z",
      });
    expect(await save("2026-11-17T00:01:30.000Z")).toBeNull();
    expect(
      await repo.releasePreparedTransactionClaim({ ...keyOf("pspt_claim"), claimedAt: first })
    ).toMatchObject({ status: "built", submitted_at: null });
    // A claim its submit abandoned is taken over once stale.
    const later = "2026-11-17T00:05:00.000Z";
    expect(
      await repo.claimPreparedTransactionSubmission({
        ...keyOf("pspt_claim"),
        claimedAt: first,
        staleBefore: "2026-11-17T00:00:00.000Z",
      })
    ).not.toBeNull();
    expect(
      await repo.claimPreparedTransactionSubmission({
        ...keyOf("pspt_claim"),
        claimedAt: later,
        staleBefore: "2026-11-17T00:03:00.000Z",
      })
    ).not.toBeNull();
    expect(await save(first)).toBeNull();
    expect(await save(later)).toMatchObject({ status: "submitted", signature: "sig_claim" });
  });

  const subscriptionKey = () => ({
    subscriptionId,
    organizationId: TEST_ORG.id,
    projectId: BUILD_PROJECT_ID,
  });

  async function seedAuthorizeBuild(id: string) {
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET status = 'pending_authorization' WHERE id = ?",
      [subscriptionId]
    );
    return required(
      await repo.createPreparedTransaction({
        ...keyOf(id),
        operation: "authorize",
        subscriberAddress: TEST_SOLANA_ADDRESSES.wallet1,
        feePayer: TEST_SOLANA_ADDRESSES.wallet2,
        unsignedTransaction: "AA==",
        lastValidBlockHeight: "100",
        createdBy: null,
        initiatedByKeyId: null,
        createdAt: "2026-11-17T00:00:00.000Z",
      })
    );
  }

  const submitted = {
    from: "pending_authorization",
    to: "authorizing",
  } as const;
  const undone = { from: "authorizing", to: "pending_authorization" } as const;

  it("holds an authorize's subscription authorizing from its submit, and returns it when it fails", async () => {
    await seedAuthorizeBuild("pspt_authorize");
    const claimedAt = "2026-11-17T00:01:00.000Z";
    await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_authorize"),
      claimedAt,
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    const recorded = required(
      await repo.recordPreparedTransactionSubmission({
        ...keyOf("pspt_authorize"),
        subscriptionMove: submitted,
        claimedAt,
        signedTransaction: "AQ==",
        signature: "sig_authorize",
        requestId: null,
        submittedAt: "2026-11-17T00:02:00.000Z",
      })
    );
    expect(recorded.status).toBe("submitted");
    expect(await repo.getSubscriptionById(subscriptionKey())).toMatchObject({
      status: "authorizing",
    });
    expect(
      await repo.finishPreparedTransaction({
        ...keyOf("pspt_authorize"),
        subscriptionMove: undone,
        status: "failed",
        error: "The transaction failed on chain",
        finishedAt: "2026-11-17T00:03:00.000Z",
      })
    ).toMatchObject({ status: "failed" });
    expect(await repo.getSubscriptionById(subscriptionKey())).toMatchObject({
      status: "pending_authorization",
    });
  });

  it("never lets an older authorize undo the newer one its subscription waits on", async () => {
    const submitAuthorize = async (id: string, minute: number) => {
      const claimedAt = `2026-11-17T00:${String(minute).padStart(2, "0")}:00.000Z`;
      await repo.claimPreparedTransactionSubmission({
        ...keyOf(id),
        claimedAt,
        staleBefore: "2026-11-17T00:00:00.000Z",
      });
      required(
        await repo.recordPreparedTransactionSubmission({
          ...keyOf(id),
          subscriptionMove: submitted,
          claimedAt,
          signedTransaction: "AQ==",
          signature: `sig_${id}`,
          requestId: null,
          submittedAt: claimedAt,
        })
      );
    };
    const timeOut = (buildId: string) =>
      repo.updateSubscription({
        ...subscriptionKey(),
        status: "pending_authorization",
        expectedStatus: "authorizing",
        forAuthorizeBuildId: buildId,
        updatedAt: "2026-11-17T01:00:00.000Z",
      });

    // A is submitted and times out, so the subscriber signs B, a newer build.
    await seedAuthorizeBuild("pspt_authorize_a");
    await submitAuthorize("pspt_authorize_a", 1);
    expect(await timeOut("pspt_authorize_a")).toMatchObject({ status: "pending_authorization" });
    required(
      await repo.createPreparedTransaction({
        ...keyOf("pspt_authorize_b"),
        operation: "authorize",
        subscriberAddress: TEST_SOLANA_ADDRESSES.wallet1,
        feePayer: TEST_SOLANA_ADDRESSES.wallet2,
        unsignedTransaction: "AA==",
        lastValidBlockHeight: "200",
        createdBy: null,
        initiatedByKeyId: null,
        createdAt: "2026-11-17T00:30:00.000Z",
      })
    );
    await submitAuthorize("pspt_authorize_b", 31);

    // A's next timeout and its later failure both leave B's authorizing alone.
    expect(await timeOut("pspt_authorize_a")).toBeNull();
    expect(
      await repo.finishPreparedTransaction({
        ...keyOf("pspt_authorize_a"),
        subscriptionMove: undone,
        status: "failed",
        error: "The transaction failed on chain",
        finishedAt: "2026-11-17T00:32:00.000Z",
      })
    ).toMatchObject({ status: "failed" });
    expect(await repo.getSubscriptionById(subscriptionKey())).toMatchObject({
      status: "authorizing",
    });
    // B answers for itself.
    expect(await timeOut("pspt_authorize_b")).toMatchObject({ status: "pending_authorization" });
  });

  it("records nothing when the authorize's subscription moved on, and finishes it either way", async () => {
    await seedAuthorizeBuild("pspt_authorize_moved");
    const claimedAt = "2026-11-17T00:01:00.000Z";
    await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_authorize_moved"),
      claimedAt,
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    await getDb(env).execute("UPDATE payment_subscriptions SET status = 'canceled' WHERE id = ?", [
      subscriptionId,
    ]);
    const record = {
      ...keyOf("pspt_authorize_moved"),
      claimedAt,
      signedTransaction: "AQ==",
      signature: "sig_authorize_moved",
      requestId: null,
      submittedAt: "2026-11-17T00:02:00.000Z",
    };
    expect(
      await repo.recordPreparedTransactionSubmission({ ...record, subscriptionMove: submitted })
    ).toBeNull();
    expect(await repo.getPreparedTransactionById(keyOf("pspt_authorize_moved"))).toMatchObject({
      status: "submitting",
    });
    // Recorded without the move, a failure still finishes the build, and the canceled
    // subscription stays as it is.
    required(await repo.recordPreparedTransactionSubmission({ ...record, subscriptionMove: null }));
    expect(
      await repo.finishPreparedTransaction({
        ...keyOf("pspt_authorize_moved"),
        subscriptionMove: undone,
        status: "failed",
        error: "The transaction expired without landing",
        finishedAt: "2026-11-17T00:03:00.000Z",
      })
    ).toMatchObject({ status: "failed" });
    expect(await repo.getSubscriptionById(subscriptionKey())).toMatchObject({ status: "canceled" });
  });

  it("keeps a submitting build live: it blocks a second build and is the one answered", async () => {
    await seedBuild("pspt_live");
    await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_live"),
      claimedAt: "2026-11-17T00:01:00.000Z",
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    expect(
      await repo.createPreparedTransaction({
        ...keyOf("pspt_live_second"),
        operation: "cancel",
        subscriberAddress: TEST_SOLANA_ADDRESSES.wallet1,
        feePayer: TEST_SOLANA_ADDRESSES.wallet2,
        unsignedTransaction: "AA==",
        lastValidBlockHeight: "100",
        createdBy: null,
        initiatedByKeyId: null,
        createdAt: "2026-11-17T00:02:00.000Z",
      })
    ).toBeNull();
    expect(
      await repo.getLivePreparedTransaction({
        organizationId: TEST_ORG.id,
        projectId: BUILD_PROJECT_ID,
        subscriptionId,
        operation: "cancel",
      })
    ).toMatchObject({ id: "pspt_live", status: "submitting" });
  });

  it("lists submitting builds whose claim went stale, and expires them", async () => {
    await seedBuild("pspt_stale_submit");
    await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_stale_submit"),
      claimedAt: "2026-11-17T00:01:00.000Z",
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    const environment = required(
      await getDb(env)
        .prepare("SELECT environment FROM projects WHERE id = ?")
        .bind(BUILD_PROJECT_ID)
        .first<{ environment: string }>()
    ).environment;
    const list = (claimedBefore: string) =>
      repo.listStaleSubmittingPreparedTransactions({ environment, claimedBefore, limit: 10 });
    expect(await list("2026-11-17T00:00:30.000Z")).toEqual([]);
    expect((await list("2026-11-17T00:05:00.000Z")).map((row) => row.id)).toEqual([
      "pspt_stale_submit",
    ]);
    expect(
      await repo.expirePreparedTransaction({
        ...keyOf("pspt_stale_submit"),
        updatedAt: "2026-11-17T00:06:00.000Z",
      })
    ).toMatchObject({ status: "expired" });
  });

  it("refuses a subscription status move its table does not list", async () => {
    await getDb(env).execute("UPDATE payment_subscriptions SET status = 'canceled' WHERE id = ?", [
      subscriptionId,
    ]);
    const update = { ...subscriptionKey(), updatedAt: "2026-11-17T00:01:00.000Z" };
    // Named from the status it read: a programming error, before any SQL.
    await expect(
      repo.updateSubscription({ ...update, status: "active", expectedStatus: "canceled" })
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    // Without it, the row's status must be a listed source.
    expect(await repo.updateSubscription({ ...update, status: "active" })).toBeNull();
    // Rewriting the current status is not a move.
    expect(await repo.updateSubscription({ ...update, status: "canceled" })).toMatchObject({
      status: "canceled",
    });
  });

  it("writes a build only under its own subscription", async () => {
    await seedBuild("pspt_parent");
    expect(
      await repo.expirePreparedTransaction({
        ...keyOf("pspt_parent"),
        subscriptionId: "psub_another",
        updatedAt: "2026-11-17T00:01:00.000Z",
      })
    ).toBeNull();
    expect(
      await repo.expirePreparedTransaction({
        ...keyOf("pspt_parent"),
        updatedAt: "2026-11-17T00:01:00.000Z",
      })
    ).toMatchObject({ status: "expired" });
  });

  it("cancels for the merchant and expires unsubmitted builds together, or does neither", async () => {
    await seedBuild("pspt_merchant");
    const tenantKey = { organizationId: TEST_ORG.id, projectId: BUILD_PROJECT_ID, subscriptionId };
    expect(
      await repo.cancelSubscriptionForMerchant({
        ...tenantKey,
        expectedStatus: "paused",
        canceledAt: "2026-11-17T00:01:00.000Z",
      })
    ).toBeNull();
    expect(await repo.getPreparedTransactionById(keyOf("pspt_merchant"))).toMatchObject({
      status: "built",
    });
    expect(
      await repo.cancelSubscriptionForMerchant({
        ...tenantKey,
        expectedStatus: "active",
        canceledAt: "2026-11-17T00:01:00.000Z",
      })
    ).toMatchObject({ status: "canceled", next_collection_due_at: null });
    expect(await repo.getPreparedTransactionById(keyOf("pspt_merchant"))).toMatchObject({
      status: "expired",
    });
  });

  it("expires a build a submit holds when the merchant cancels", async () => {
    await seedBuild("pspt_merchant_submitting");
    await repo.claimPreparedTransactionSubmission({
      ...keyOf("pspt_merchant_submitting"),
      claimedAt: "2026-11-17T00:01:00.000Z",
      staleBefore: "2026-11-17T00:00:00.000Z",
    });
    expect(
      await repo.cancelSubscriptionForMerchant({
        organizationId: TEST_ORG.id,
        projectId: BUILD_PROJECT_ID,
        subscriptionId,
        expectedStatus: "active",
        canceledAt: "2026-11-17T00:02:00.000Z",
      })
    ).toMatchObject({ status: "canceled" });
    expect(await repo.getPreparedTransactionById(keyOf("pspt_merchant_submitting"))).toMatchObject({
      status: "expired",
    });
  });

  it("cancels a paused subscription for the merchant, clearing its pause reason", async () => {
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET status = 'paused', paused_reason = 'destination_unavailable' WHERE id = ?",
      [subscriptionId]
    );
    expect(
      await repo.cancelSubscriptionForMerchant({
        organizationId: TEST_ORG.id,
        projectId: BUILD_PROJECT_ID,
        subscriptionId,
        expectedStatus: "paused",
        canceledAt: "2026-11-17T00:01:00.000Z",
      })
    ).toMatchObject({ status: "canceled", paused_reason: null });
  });
});

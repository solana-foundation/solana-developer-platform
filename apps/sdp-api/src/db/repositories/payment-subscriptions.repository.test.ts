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

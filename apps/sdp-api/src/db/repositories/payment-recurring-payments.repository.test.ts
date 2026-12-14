import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { CLUSTER_BY_SDP_ENVIRONMENT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { seedProjectCryptoWalletCounterparty } from "@/test/helpers/counterparties";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedRecurringDatabaseTenant, testSignature } from "@/test/helpers/recurring-payments";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { createPostgresCounterpartiesRepository } from "./counterparty.repository.postgres";
import { createPostgresCounterpartyAccountsRepository } from "./counterparty-account.repository.postgres";
import type {
  PaymentRecurringPaymentsRepository,
  RecurringPaymentStepSignatureSlot,
} from "./payment-recurring-payments.repository";
import { createPostgresPaymentRecurringPaymentsRepository } from "./payment-recurring-payments.repository.postgres";
import { createPostgresPaymentSubscriptionsRepository } from "./payment-subscriptions.repository.postgres";

const TEST_PROJECT_ID = "prj_recurring_payments_repo_test";
const TEST_CUSTODY_WALLET_ID = "cwlt_recurring_payments_repo_test";
const TEST_SIBLING_CUSTODY_WALLET_ID = "cwlt_recurring_payments_repo_sibling";
const TEST_PROVIDER_WALLET_ID = "wallet_recurring_payments_repo_test";
const TEST_SOURCE_ADDRESS = "Sender111111111111111111111111111111111";

async function activateRecurringPaymentWithSubscription(input: {
  recurringPaymentId: string;
  projectId: string;
  ownerWalletId: string;
  counterpartyId: string;
  token: string;
  planId: string;
  subscriptionId: string;
  createdAt: string;
  nextCollectionDueAt: string;
}): Promise<void> {
  const db = getDb(env);
  const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(db);
  await subscriptionsRepo.createPlan({
    recurringOwned: true,
    id: input.planId,
    organizationId: TEST_ORG.id,
    projectId: input.projectId,
    ownerWalletId: input.ownerWalletId,
    ownerAddress: TEST_SOURCE_ADDRESS,
    token: input.token,
    amount: "10.00",
    periodHours: 24,
    programPlanId: "1",
    planPda: null,
    destinationAddress: "Destination111111111111111111111111111111",
    pullerWalletId: null,
    pullerAddress: null,
    metadataUri: null,
    status: "active",
    createdBy: TEST_USER.id,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  });
  await subscriptionsRepo.createSubscription({
    recurringOwned: true,
    id: input.subscriptionId,
    organizationId: TEST_ORG.id,
    projectId: input.projectId,
    planId: input.planId,
    counterpartyId: input.counterpartyId,
    subscriberAddress: TEST_SOURCE_ADDRESS,
    subscriberTokenAccount: null,
    subscriptionPda: null,
    subscriptionAuthorityAddress: null,
    authorizationSignature: null,
    status: "active",
    currentPeriodStartAt: input.createdAt,
    nextCollectionDueAt: input.nextCollectionDueAt,
    createdBy: TEST_USER.id,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  });
  await db
    .prepare(
      `UPDATE payment_recurring_payments
          SET status = 'active', plan_id = ?, subscription_id = ?, next_collection_due_at = ?
        WHERE id = ?`
    )
    .bind(input.planId, input.subscriptionId, input.nextCollectionDueAt, input.recurringPaymentId)
    .run();
}

describe("PaymentRecurringPaymentsRepository (postgres)", () => {
  let repo: PaymentRecurringPaymentsRepository;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    const db = getDb(env);
    await db.prepare("DELETE FROM payment_recurring_payment_update_events").run();
    await db.prepare("DELETE FROM payment_recurring_payment_update_attempts").run();
    await db.prepare("DELETE FROM payment_recurring_payments").run();
    await db.prepare("DELETE FROM counterparty_accounts").run();
    await db.prepare("DELETE FROM counterparties").run();
    await db.prepare("DELETE FROM projects").run();

    await seedRecurringDatabaseTenant({
      organizationId: TEST_ORG.id,
      organizationName: TEST_ORG.name,
      organizationSlug: TEST_ORG.slug,
      userId: TEST_USER.id,
      userEmail: TEST_USER.email,
      projectId: TEST_PROJECT_ID,
      custodyWalletId: TEST_CUSTODY_WALLET_ID,
      providerWalletId: TEST_PROVIDER_WALLET_ID,
      publicKey: TEST_SOURCE_ADDRESS,
    });
    await seedManagedCustodyWallet(db, {
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      provider: "privy",
      id: TEST_SIBLING_CUSTODY_WALLET_ID,
      walletId: TEST_PROVIDER_WALLET_ID,
      publicKey: TEST_SOURCE_ADDRESS,
    });

    repo = createPostgresPaymentRecurringPaymentsRepository(db);
  });

  async function seedCounterpartyAccount() {
    const counterpartiesRepo = createPostgresCounterpartiesRepository(getDb(env));
    const counterpartyAccountsRepo = createPostgresCounterpartyAccountsRepository(getDb(env));
    const counterparty = await counterpartiesRepo.createCounterparty({
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      externalId: null,
      entityType: "individual",
      displayName: "Acme Recipient",
      providerData: {},
      createdBy: TEST_USER.id,
    });
    if (!counterparty) {
      throw new Error("failed to seed counterparty");
    }

    const account = await counterpartyAccountsRepo.createCounterpartyAccount({
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      counterpartyId: counterparty.id,
      accountKind: "crypto_wallet",
      label: "Acme Solana",
      details: { network: "solana", address: "Destination111111111111111111111111111111" },
    });
    if (!account) {
      throw new Error("failed to seed counterparty account");
    }

    return { account, counterparty };
  }

  it("guards pending updates with the expected updated_at value", async () => {
    const { account, counterparty } = await seedCounterpartyAccount();
    const createdAt = "2026-06-29T12:00:00.000Z";
    const created = await repo.createRecurringPayment({
      id: "recpay_repo_guard",
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      sourceCustodyWalletId: TEST_CUSTODY_WALLET_ID,
      sourceWalletId: "wallet_sender",
      sourceAddress: "Sender111111111111111111111111111111111",
      counterpartyId: counterparty.id,
      counterpartyAccountId: account.id,
      destinationAddress: "Destination111111111111111111111111111111",
      token: "USDC",
      amount: "10.00",
      periodHours: 24,
      firstCollectionAt: null,
      metadataUri: null,
      createdBy: TEST_USER.id,
      createdAt,
      updatedAt: createdAt,
      idempotencyKey: null,
      idempotencyFingerprint: null,
    });
    expect(created).not.toBeNull();
    if (created === null) throw new Error("Failed to create recurring payment");

    const staleUpdate = await repo.updateRecurringPayment({
      recurringPaymentId: created.id,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      amount: "20.00",
      expectedStatus: "pending_activation",
      expectedUpdatedAt: "2026-06-29T11:59:59.000Z",
      updatedAt: "2026-06-29T12:01:00.000Z",
    });

    expect(staleUpdate).toBeNull();

    const updated = await repo.updateRecurringPayment({
      recurringPaymentId: created.id,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      amount: "20.00",
      expectedStatus: "pending_activation",
      expectedUpdatedAt: created.updated_at,
      updatedAt: "2026-06-29T12:01:00.000Z",
    });

    expect(updated).not.toBeNull();
    if (updated === null) throw new Error("Failed to update recurring payment");
    expect(updated.amount).toBe("20.00");
  });

  it("does not activate a canceled recurring payment with a stale activation writer", async () => {
    const { account, counterparty } = await seedCounterpartyAccount();
    const createdAt = "2026-06-29T12:00:00.000Z";
    const created = await repo.createRecurringPayment({
      id: "recpay_repo_stale_activation",
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      sourceCustodyWalletId: TEST_CUSTODY_WALLET_ID,
      sourceWalletId: TEST_PROVIDER_WALLET_ID,
      sourceAddress: TEST_SOURCE_ADDRESS,
      counterpartyId: counterparty.id,
      counterpartyAccountId: account.id,
      destinationAddress: "Destination111111111111111111111111111111",
      token: "USDC",
      amount: "10.00",
      periodHours: 24,
      firstCollectionAt: null,
      metadataUri: null,
      createdBy: TEST_USER.id,
      createdAt,
      updatedAt: createdAt,
      idempotencyKey: null,
      idempotencyFingerprint: null,
    });
    expect(created).not.toBeNull();
    if (created === null) throw new Error("Failed to create recurring payment");
    await getDb(env)
      .prepare("UPDATE payment_recurring_payments SET status = 'canceled' WHERE id = ?")
      .bind(created.id)
      .run();
    const before = await repo.getRecurringPaymentById({
      recurringPaymentId: created.id,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
    });

    const updated = await repo.updateRecurringPaymentActivation({
      recurringPaymentId: created.id,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      status: "active",
      planId: "psp_stale",
      subscriptionId: "psub_stale",
      updatedAt: "2026-06-29T12:01:00.000Z",
    });

    expect(updated).toBeNull();
    expect(
      await repo.getRecurringPaymentById({
        recurringPaymentId: created.id,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
      })
    ).toEqual(before);
  });

  it("issues a new lease on every claim and holds the row only for the latest lease", async () => {
    const { account, counterparty } = await seedCounterpartyAccount();
    const createdAt = "2026-06-29T12:00:00.000Z";
    const created = required(
      await repo.createRecurringPayment({
        id: "recpay_repo_lease",
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        sourceCustodyWalletId: TEST_CUSTODY_WALLET_ID,
        sourceWalletId: TEST_PROVIDER_WALLET_ID,
        sourceAddress: TEST_SOURCE_ADDRESS,
        counterpartyId: counterparty.id,
        counterpartyAccountId: account.id,
        destinationAddress: "Destination111111111111111111111111111111",
        token: "USDC",
        amount: "10.00",
        periodHours: 24,
        firstCollectionAt: null,
        metadataUri: null,
        createdBy: TEST_USER.id,
        createdAt,
        updatedAt: createdAt,
        idempotencyKey: null,
        idempotencyFingerprint: null,
      })
    );
    const scope = {
      recurringPaymentId: created.id,
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
      operation: "activation",
    } as const;
    // Never claimed: no lease is held, so none matches.
    await expect(
      repo.assertRecurringPaymentLease({ ...scope, leaseId: "lease_none" })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Recurring payment activation was taken over by another run",
    });

    const first = required(
      await repo.claimRecurringPaymentActivation({
        recurringPaymentId: created.id,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        updatedAt: createdAt,
        activatedBy: null,
      })
    );
    expect(first.lease_id).toMatch(/^lease_/);
    await expect(
      repo.assertRecurringPaymentLease({ ...scope, leaseId: first.lease_id })
    ).resolves.toBeUndefined();

    // A takeover once the claim is stale writes a new lease; the first run's no longer holds.
    const takenOver = required(
      await repo.claimRecurringPaymentActivation({
        recurringPaymentId: created.id,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        updatedAt: "2026-06-29T12:30:00.000Z",
        staleBefore: "2026-06-29T12:15:00.000Z",
        activatedBy: null,
      })
    );
    expect(takenOver.lease_id).toMatch(/^lease_/);
    expect(takenOver.lease_id).not.toBe(first.lease_id);
    await expect(
      repo.assertRecurringPaymentLease({ ...scope, leaseId: first.lease_id })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      repo.assertRecurringPaymentLease({ ...scope, leaseId: takenOver.lease_id })
    ).resolves.toBeUndefined();
    // Another tenant's scope never matches the lease.
    await expect(
      repo.assertRecurringPaymentLease({
        ...scope,
        projectId: "prj_other",
        leaseId: takenOver.lease_id,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("clears a step's signature only while its slot still holds that signature", async () => {
    const { account, counterparty } = await seedCounterpartyAccount();
    const createdAt = "2026-06-29T12:00:00.000Z";
    const created = required(
      await repo.createRecurringPayment({
        id: "recpay_repo_clear_signature",
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        sourceCustodyWalletId: TEST_CUSTODY_WALLET_ID,
        sourceWalletId: TEST_PROVIDER_WALLET_ID,
        sourceAddress: TEST_SOURCE_ADDRESS,
        counterpartyId: counterparty.id,
        counterpartyAccountId: account.id,
        destinationAddress: "Destination111111111111111111111111111111",
        token: "USDC",
        amount: "10.00",
        periodHours: 24,
        firstCollectionAt: null,
        metadataUri: null,
        createdBy: TEST_USER.id,
        createdAt,
        updatedAt: createdAt,
        idempotencyKey: null,
        idempotencyFingerprint: null,
      })
    );
    const attempt = required(
      await repo.createActivationAttempt({
        id: "prpa_repo_clear_signature",
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        recurringPaymentId: created.id,
        status: "processing",
        stage: "authorize_subscription",
        planCreationSignature: null,
        authorizationSignature: null,
        error: null,
        metadata: {},
        createdAt,
        updatedAt: createdAt,
      })
    );
    required(
      await repo.updateActivationAttempt({
        attemptId: attempt.id,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        authorizationSetupSignature: testSignature(3),
        lastValidBlockHeight: "1000",
        updatedAt: createdAt,
      })
    );
    await getDb(env)
      .prepare("UPDATE payment_recurring_payments SET plan_creation_signature = ? WHERE id = ?")
      .bind(testSignature(1), created.id)
      .run();
    const planSlot: RecurringPaymentStepSignatureSlot = {
      row: "recurring_payment",
      column: "plan_creation_signature",
    };
    const setupSlot: RecurringPaymentStepSignatureSlot = {
      row: "activation_attempt",
      column: "authorization_setup_signature",
    };
    const clear = (input: {
      slot: RecurringPaymentStepSignatureSlot;
      id: string;
      projectId: string;
      signature: string;
    }) =>
      repo.clearStepSignature({
        ...input,
        organizationId: TEST_ORG.id,
        updatedAt: "2026-06-29T12:05:00.000Z",
      });
    const savedSignatures = () =>
      getDb(env)
        .prepare(
          `SELECT rp.plan_creation_signature,
                  a.authorization_setup_signature AS setup_signature,
                  a.last_valid_block_height
             FROM payment_recurring_payments rp
             JOIN payment_recurring_payment_activation_attempts a ON a.recurring_payment_id = rp.id
            WHERE rp.id = ?`
        )
        .bind(created.id)
        .first<{
          plan_creation_signature: string | null;
          setup_signature: string | null;
          last_valid_block_height: string | null;
        }>();

    const planHeld = { slot: planSlot, id: created.id, projectId: TEST_PROJECT_ID };
    const setupHeld = { slot: setupSlot, id: attempt.id, projectId: TEST_PROJECT_ID };
    expect(await clear({ ...planHeld, signature: testSignature(2) })).toBe(false);
    expect(await clear({ ...setupHeld, signature: testSignature(2) })).toBe(false);
    expect(
      await clear({
        ...planHeld,
        projectId: `${TEST_PROJECT_ID}_production`,
        signature: testSignature(1),
      })
    ).toBe(false);
    expect(await savedSignatures()).toEqual({
      plan_creation_signature: testSignature(1),
      setup_signature: testSignature(3),
      last_valid_block_height: "1000",
    });

    expect(await clear({ ...planHeld, signature: testSignature(1) })).toBe(true);
    expect(await savedSignatures()).toEqual({
      plan_creation_signature: null,
      setup_signature: testSignature(3),
      last_valid_block_height: "1000",
    });
    expect(await clear({ ...setupHeld, signature: testSignature(3) })).toBe(true);
    expect(await savedSignatures()).toEqual({
      plan_creation_signature: null,
      setup_signature: null,
      last_valid_block_height: null,
    });
  });

  it("passes a stale cancel claim only to a takeover naming no status, and lets only the claim holding the row release it", async () => {
    const { account, counterparty } = await seedCounterpartyAccount();
    const tenant = {
      recurringPaymentId: "recpay_repo_cancel_claim",
      organizationId: TEST_ORG.id,
      projectId: TEST_PROJECT_ID,
    };
    const staleAt = "2026-06-29T12:00:00.000Z";
    required(
      await repo.createRecurringPayment({
        id: tenant.recurringPaymentId,
        organizationId: TEST_ORG.id,
        projectId: TEST_PROJECT_ID,
        sourceCustodyWalletId: TEST_CUSTODY_WALLET_ID,
        sourceWalletId: TEST_PROVIDER_WALLET_ID,
        sourceAddress: TEST_SOURCE_ADDRESS,
        counterpartyId: counterparty.id,
        counterpartyAccountId: account.id,
        destinationAddress: "Destination111111111111111111111111111111",
        token: "USDC",
        amount: "10.00",
        periodHours: 24,
        firstCollectionAt: null,
        metadataUri: null,
        createdBy: TEST_USER.id,
        createdAt: staleAt,
        updatedAt: staleAt,
        idempotencyKey: null,
        idempotencyFingerprint: null,
      })
    );
    await activateRecurringPaymentWithSubscription({
      recurringPaymentId: tenant.recurringPaymentId,
      projectId: TEST_PROJECT_ID,
      ownerWalletId: TEST_PROVIDER_WALLET_ID,
      counterpartyId: counterparty.id,
      token: "USDC",
      planId: "psp_recurring_repo_cancel_claim",
      subscriptionId: "psub_recurring_repo_cancel_claim",
      createdAt: staleAt,
      nextCollectionDueAt: "2026-06-30T12:00:00.000Z",
    });
    const claim = (claimedFrom: "active" | null, updatedAt: string) =>
      repo.claimRecurringPaymentCancel({
        ...tenant,
        claimedFrom,
        pausedReason: null,
        updatedAt,
        staleBefore: "2026-06-29T12:15:00.000Z",
      });
    const release = (claimedUpdatedAt: string) =>
      repo.releaseRecurringPaymentCancelClaim({
        ...tenant,
        status: "active",
        pausedReason: null,
        claimedUpdatedAt,
        updatedAt: "2026-06-29T12:30:00.000Z",
      });

    const stale = required(await claim("active", staleAt));
    expect(await claim("active", "2026-06-29T12:20:00.000Z")).toBeNull();
    const takenOver = required(await claim(null, "2026-06-29T12:20:00.000Z"));

    expect(await release(stale.updated_at)).toBeNull();
    expect(required(await repo.getRecurringPaymentById(tenant))).toMatchObject({
      status: "canceling",
      updated_at: takenOver.updated_at,
    });
    expect(await release(takenOver.updated_at)).toMatchObject({ status: "active" });
  });
});

describe("PaymentRecurringPaymentsRepository collection job reads (postgres)", () => {
  const PROJECT_ID_BY_ENVIRONMENT = {
    sandbox: TEST_PROJECT_ID,
    production: `${TEST_PROJECT_ID}_production`,
  } as const satisfies Record<SdpEnvironment, string>;
  const SOURCE_WALLET_BY_ENVIRONMENT = {
    sandbox: { custodyWalletId: TEST_CUSTODY_WALLET_ID, walletId: TEST_PROVIDER_WALLET_ID },
    production: {
      custodyWalletId: "cwlt_recurring_payments_repo_production",
      walletId: "wallet_recurring_payments_repo_production",
    },
  } as const satisfies Record<SdpEnvironment, { custodyWalletId: string; walletId: string }>;
  const STALE_AT = "2026-06-29T12:00:00.000Z";
  const DUE_AT = "2026-06-30T12:00:00.000Z";
  const READ_AT = "2026-07-01T00:00:00.000Z";
  let repo: PaymentRecurringPaymentsRepository;

  function recurringPaymentId(environment: SdpEnvironment): string {
    return `recpay_repo_job_${environment}`;
  }

  function subscriptionId(environment: SdpEnvironment): string {
    return `psub_recurring_repo_job_${environment}`;
  }

  function usdcMint(environment: SdpEnvironment): string {
    return WELL_KNOWN_TOKENS.USDC.mints[CLUSTER_BY_SDP_ENVIRONMENT[environment]].address;
  }

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await seedRecurringDatabaseTenant({
      organizationId: TEST_ORG.id,
      organizationName: TEST_ORG.name,
      organizationSlug: TEST_ORG.slug,
      userId: TEST_USER.id,
      userEmail: TEST_USER.email,
      projectId: PROJECT_ID_BY_ENVIRONMENT.sandbox,
      custodyWalletId: SOURCE_WALLET_BY_ENVIRONMENT.sandbox.custodyWalletId,
      providerWalletId: SOURCE_WALLET_BY_ENVIRONMENT.sandbox.walletId,
      publicKey: TEST_SOURCE_ADDRESS,
    });
    await seedUnreadPrivyWallet(db, {
      organizationId: TEST_ORG.id,
      projectId: PROJECT_ID_BY_ENVIRONMENT.production,
      createdBy: TEST_USER.id,
      custodyWalletId: SOURCE_WALLET_BY_ENVIRONMENT.production.custodyWalletId,
      walletId: SOURCE_WALLET_BY_ENVIRONMENT.production.walletId,
      publicKey: TEST_SOURCE_ADDRESS,
    });
    repo = createPostgresPaymentRecurringPaymentsRepository(db);
    for (const environment of SDP_ENVIRONMENTS) {
      const projectId = PROJECT_ID_BY_ENVIRONMENT[environment];
      const sourceWallet = SOURCE_WALLET_BY_ENVIRONMENT[environment];
      const counterpartyId = `cpty_recurring_repo_job_${environment}`;
      const counterpartyAccountId = `cpa_recurring_repo_job_${environment}`;
      await seedProjectCryptoWalletCounterparty(db, {
        organizationId: TEST_ORG.id,
        projectId,
        createdBy: TEST_USER.id,
        counterpartyId,
        counterpartyAccountId,
        walletAddress: "Destination111111111111111111111111111111",
      });
      await repo.createRecurringPayment({
        id: recurringPaymentId(environment),
        organizationId: TEST_ORG.id,
        projectId,
        sourceCustodyWalletId: sourceWallet.custodyWalletId,
        sourceWalletId: sourceWallet.walletId,
        sourceAddress: TEST_SOURCE_ADDRESS,
        counterpartyId,
        counterpartyAccountId,
        destinationAddress: "Destination111111111111111111111111111111",
        token: usdcMint(environment),
        amount: "10.00",
        periodHours: 24,
        firstCollectionAt: null,
        metadataUri: null,
        createdBy: TEST_USER.id,
        createdAt: STALE_AT,
        updatedAt: STALE_AT,
        idempotencyKey: null,
        idempotencyFingerprint: null,
      });
      await activateRecurringPaymentWithSubscription({
        recurringPaymentId: recurringPaymentId(environment),
        projectId,
        ownerWalletId: sourceWallet.walletId,
        counterpartyId,
        token: usdcMint(environment),
        planId: `psp_recurring_repo_job_${environment}`,
        subscriptionId: subscriptionId(environment),
        createdAt: STALE_AT,
        nextCollectionDueAt: DUE_AT,
      });
    }
  });

  async function setBothStatuses(status: "activating" | "updating"): Promise<void> {
    await getDb(env).prepare("UPDATE payment_recurring_payments SET status = ?").bind(status).run();
  }

  const JOB_READS: readonly {
    read: string;
    prepare: () => Promise<void>;
    list: (environment: SdpEnvironment) => Promise<readonly { id: string }[]>;
  }[] = [
    {
      read: "listStaleLifecyclePayments",
      prepare: () => setBothStatuses("activating"),
      list: (environment) =>
        repo.listStaleLifecyclePayments({ environment, staleBefore: READ_AT, limit: 10 }),
    },
    {
      read: "listStaleUpdatePayments",
      prepare: () => setBothStatuses("updating"),
      list: (environment) =>
        repo.listStaleUpdatePayments({ environment, staleBefore: READ_AT, limit: 10 }),
    },
    {
      read: "listRecoverableCollectionPayments",
      prepare: async () => {
        for (const environment of SDP_ENVIRONMENTS) {
          await createPostgresPaymentSubscriptionsRepository(getDb(env)).createCollectionAttempt({
            id: `psca_recurring_repo_job_${environment}`,
            organizationId: TEST_ORG.id,
            projectId: PROJECT_ID_BY_ENVIRONMENT[environment],
            subscriptionId: subscriptionId(environment),
            transferId: null,
            token: usdcMint(environment),
            amount: "10.00",
            dueAt: DUE_AT,
            attemptedAt: STALE_AT,
            status: "processing",
            signature: null,
            error: null,
            metadata: {
              source: "automated",
              recurringPaymentId: recurringPaymentId(environment),
              initiatedByKeyId: null,
            },
            createdAt: STALE_AT,
            updatedAt: STALE_AT,
          });
        }
      },
      list: (environment) =>
        repo.listRecoverableCollectionPayments({ environment, staleBefore: READ_AT, limit: 10 }),
    },
    {
      read: "listDueCollectionPayments",
      prepare: async () => {},
      list: (environment) =>
        repo.listDueCollectionPayments({
          environment,
          dueBefore: READ_AT,
          retryBefore: READ_AT,
          limit: 10,
        }),
    },
  ];

  describe.each(JOB_READS)("$read", ({ prepare, list }) => {
    it.each(SDP_ENVIRONMENTS)("returns only the %s project's row", async (environment) => {
      await prepare();

      const rows = await list(environment);

      expect(rows.map((row) => row.id)).toEqual([recurringPaymentId(environment)]);
    });
  });

  it("uses the same stale cutoff for scans and claims with historical timestamps", async () => {
    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      const repo = createPostgresPaymentRecurringPaymentsRepository(asTransactionalClient(tx));
      const id = recurringPaymentId("sandbox");
      const storedUpdatedAt = "2026-07-01T01:00:00+01:00";
      await tx.execute(
        "UPDATE payment_recurring_payments SET status = 'updating', updated_at = ? WHERE id = ?",
        [storedUpdatedAt, id]
      );
      const scan = { environment: "sandbox", staleBefore: READ_AT, limit: 10 } as const;
      const claim = {
        organizationId: TEST_ORG.id,
        projectId: PROJECT_ID_BY_ENVIRONMENT.sandbox,
        recurringPaymentId: id,
        updatedAt: READ_AT,
        activatedBy: null,
      };
      const before = "2026-06-30T23:59:59.999Z";
      expect(await repo.listStaleUpdatePayments({ ...scan, staleBefore: before })).toEqual([]);
      expect(await repo.claimRecurringPaymentUpdate({ ...claim, staleBefore: before })).toBeNull();
      expect(await repo.listStaleUpdatePayments(scan)).toMatchObject([
        { id, updated_at: storedUpdatedAt, oldest_updated_at: READ_AT, stale_count: 1 },
      ]);
      expect(
        await repo.claimRecurringPaymentUpdate({ ...claim, staleBefore: READ_AT })
      ).toMatchObject({
        id,
        updated_at: READ_AT,
      });
    });
  });

  it("agrees on the failed attempt cooldown in the scan and collection recheck", async () => {
    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      const db = asTransactionalClient(tx);
      const repo = createPostgresPaymentRecurringPaymentsRepository(db);
      const subscriptions = createPostgresPaymentSubscriptionsRepository(db);
      const id = recurringPaymentId("sandbox");
      const dueAt = "2026-07-01T01:00:00+01:00";
      await tx.execute(
        "UPDATE payment_recurring_payments SET next_collection_due_at = ? WHERE id = ?",
        [dueAt, id]
      );
      const cycle = {
        organizationId: TEST_ORG.id,
        projectId: PROJECT_ID_BY_ENVIRONMENT.sandbox,
        subscriptionId: subscriptionId("sandbox"),
        dueAt,
      };
      const attemptId = "psca_recurring_repo_cooldown";
      await subscriptions.createCollectionAttempt({
        ...cycle,
        id: attemptId,
        transferId: null,
        token: usdcMint("sandbox"),
        amount: "10.00",
        attemptedAt: READ_AT,
        status: "failed",
        signature: null,
        error: "Collection failed",
        metadata: { source: "automated", recurringPaymentId: id, initiatedByKeyId: null },
        createdAt: READ_AT,
        updatedAt: READ_AT,
      });

      const cases = [
        { updatedAt: "2026-07-01 00:00:00.001", blocks: true },
        { updatedAt: "2026-07-01T00:00:00Z", blocks: false },
        { updatedAt: "unreadable", blocks: true },
      ];
      for (const { updatedAt, blocks } of cases) {
        await tx.execute(
          "UPDATE payment_subscription_collection_attempts SET updated_at = ? WHERE id = ?",
          [updatedAt, attemptId]
        );
        const due = await repo.listDueCollectionPayments({
          environment: "sandbox",
          dueBefore: READ_AT,
          retryBefore: READ_AT,
          limit: 10,
        });
        const failure = await subscriptions.getCollectionAttemptByDue({
          ...cycle,
          statuses: ["failed"],
          updatedAfterOrUnreadable: READ_AT,
        });
        expect(due.map((row) => row.next_collection_due_at)).toEqual(blocks ? [] : [dueAt]);
        expect(failure?.id ?? null).toBe(blocks ? attemptId : null);
      }
    });
  });
});

import {
  IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES,
  IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  type PaymentSubscriptionCollectionAttemptMetadata,
  RECURRING_PAYMENT_STATUSES_CLAIMING_AUTHORITY,
} from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import {
  refuseIfSubscriptionAuthorityRevokedSince,
  refuseWhileSubscriptionAuthorityRevokes,
} from "@/services/payments/recurring-payments/shared";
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
import {
  createPostgresSubscriptionAuthorityRevocationsRepository,
  type SubscriptionAuthorityRevocationsRepository,
} from "./subscription-authority-revocations.repository";

const { wallet1: WALLET, wallet2: AUTHORITY, wallet3: OTHER_AUTHORITY } = TEST_SOLANA_ADDRESSES;
const NOW = "2026-10-21T12:00:00.000Z";
const RETRY_FAILED_BEFORE = "2026-10-21T06:00:00.000Z";
/** Past a period-24 subscription's 24h period plus the 1h margin. */
const LONG_AGO = "2026-10-19T12:00:00.000Z";
/** Inside the period plus margin, so a canceled subscription may still be resumed. */
const RECENTLY = "2026-10-21T00:00:00.000Z";

describe("SubscriptionAuthorityRevocationsRepository (postgres)", () => {
  let repo: SubscriptionAuthorityRevocationsRepository;
  let tenant: SubscriptionAuthorityTenant;

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    tenant = await seedSubscriptionAuthorityTenant({
      projectId: "prj_authority_revocations_test",
      custodyWalletId: "cwlt_authority_revocations_test",
      providerWalletId: "wallet_authority_revocations_test",
      walletAddress: WALLET,
    });
    repo = createPostgresSubscriptionAuthorityRevocationsRepository(getDb(env));
  });

  function canceledSchedule(changedAt = LONG_AGO, authority = AUTHORITY) {
    return seedAuthoritySubscription(tenant, {
      authority,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt,
      recurring: { status: "canceled" },
    });
  }

  function inTimestampSession<T>(
    run: (transactionRepo: SubscriptionAuthorityRevocationsRepository) => Promise<T>
  ): Promise<T> {
    return getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      return run(createPostgresSubscriptionAuthorityRevocationsRepository(tx));
    });
  }

  function list(idleBefore = NOW, retryFailedBefore = RETRY_FAILED_BEFORE) {
    return inTimestampSession((transactionRepo) =>
      transactionRepo.listRevocableAuthorities({
        environment: "sandbox",
        idleBefore,
        retryFailedBefore,
        limit: 25,
      })
    );
  }

  async function offered(idleBefore = NOW, retryFailedBefore = RETRY_FAILED_BEFORE) {
    return (await list(idleBefore, retryFailedBefore)).map(
      (row) => row.subscription_authority_address
    );
  }

  function claim(
    id: string,
    authority = AUTHORITY,
    { idleBefore = NOW, retryFailedBefore = RETRY_FAILED_BEFORE } = {}
  ) {
    return inTimestampSession(async (transactionRepo) => {
      await transactionRepo.lockWalletAuthorities(WALLET);
      return transactionRepo.claimRevocation({
        id,
        leaseId: `lease_${id}`,
        organizationId: TEST_ORG.id,
        projectId: tenant.projectId,
        environment: "sandbox",
        custodyWalletId: tenant.custodyWalletId,
        walletAddress: WALLET,
        tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        subscriptionAuthorityAddress: authority,
        idleBefore,
        retryFailedBefore,
        now: NOW,
      });
    });
  }

  it("offers an authority once its only schedule was canceled more than a period ago", async () => {
    await canceledSchedule();

    expect(await list()).toEqual([
      {
        organization_id: TEST_ORG.id,
        project_id: tenant.projectId,
        custody_wallet_id: tenant.custodyWalletId,
        wallet_address: WALLET,
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        subscription_authority_address: AUTHORITY,
      },
    ]);
  });

  it("never offers a direct subscriber's authority: it is the subscriber's, not a custody wallet's", async () => {
    // A direct subscription (PRO-2493): an external wallet subscribed, so SDP cannot sign its
    // authority's revoke, and the authority may serve the subscriber's other plans.
    const { subscriptionId } = await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: LONG_AGO,
      recurring: null,
    });
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET subscriber_address = ? WHERE id = ?",
      ["External1111111111111111111111111111111111", subscriptionId]
    );

    expect(await list()).toEqual([]);
  });

  it("offers an authority an update left behind when it moved the schedule's wallet or token", async () => {
    // The recurring payment now names another authority; only its old subscription names this one.
    await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: LONG_AGO,
      recurring: null,
    });

    expect(await offered()).toEqual([AUTHORITY]);
  });

  it("releases a subscription left awaiting authorization once nothing can still authorize it", async () => {
    const { recurringPaymentId } = await canceledSchedule();
    const pending = await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "pending_authorization",
      changedAt: LONG_AGO,
      recurring: null,
    });
    await seedRecurringPaymentUpdateAttempt(tenant, {
      id: "rpua_replacement",
      recurringPaymentId: required(recurringPaymentId),
      status: "processing",
      stage: "authorize_subscription",
      oldSubscriptionId: null,
      newSubscriptionId: pending.subscriptionId,
    });

    // The replacement update is still in flight: its authorization may land.
    expect(await list()).toEqual([]);

    // A live recurring payment still names it as its subscription.
    await getDb(env).execute(
      "UPDATE payment_recurring_payment_update_attempts SET status = 'failed' WHERE id = 'rpua_replacement'"
    );
    // Reviving a canceled schedule is refused outside a test database (migration 0199).
    await getDb(env).transaction(async (tx) => {
      await tx.execute("SELECT set_config('sdp.test_rewind_canceled', 'on', true)", []);
      await tx.execute(
        "UPDATE payment_recurring_payments SET status = 'pending_activation', subscription_id = ? WHERE id = ?",
        [pending.subscriptionId, required(recurringPaymentId)]
      );
    });
    expect(await list()).toEqual([]);

    // The update failed and the payment that named it was canceled: nothing can authorize it.
    await getDb(env).execute(
      "UPDATE payment_recurring_payments SET status = 'canceled' WHERE id = ?",
      [required(recurringPaymentId)]
    );
    expect(await offered()).toEqual([AUTHORITY]);
  });

  it("keeps an authority a standalone subscription awaiting authorization may be using", async () => {
    await canceledSchedule();
    // From the subscriptions API: no recurring payment or update names it, and its row stays
    // pending after the caller's authorization lands.
    await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "pending_authorization",
      changedAt: LONG_AGO,
      recurring: null,
    });

    expect(await list()).toEqual([]);
  });

  it("frees a recurring payment's canceled subscription at once but holds a standalone one through its period", async () => {
    await canceledSchedule(RECENTLY);
    expect(await offered()).toEqual([AUTHORITY]);

    await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: RECENTLY,
      recurring: null,
    });
    expect(await list()).toEqual([]);
    expect(await claim("psar_recent")).toBeNull();
  });

  it("uses UTC for the standalone idle cutoff in both the scan and the claim", async () => {
    await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: "2026-10-20 11:00:00",
      recurring: null,
    });

    const idleBefore = "2026-10-21T11:59:59.999Z";
    expect(await offered(idleBefore)).toEqual([]);
    expect(await claim("psar_too_soon", AUTHORITY, { idleBefore })).toBeNull();
    expect(await offered()).toEqual([AUTHORITY]);
    expect(await claim("psar_at_cutoff")).toMatchObject({ status: "processing" });
  });

  it("holds an unreadable standalone cancellation without blocking another authority", async () => {
    const { subscriptionId } = await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: LONG_AGO,
      recurring: null,
    });
    await canceledSchedule(LONG_AGO, OTHER_AUTHORITY);
    await getDb(env).execute("UPDATE payment_subscriptions SET canceled_at = ? WHERE id = ?", [
      "unreadable",
      subscriptionId,
    ]);

    expect(await offered()).toEqual([OTHER_AUTHORITY]);
    expect(await claim("psar_unreadable")).toBeNull();
    expect(await claim("psar_readable", OTHER_AUTHORITY)).toMatchObject({ status: "processing" });
  });

  it("keeps an authority while any other subscription or recurring payment on it is live", async () => {
    await canceledSchedule();
    const live = await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "active",
      changedAt: LONG_AGO,
      recurring: null,
    });
    expect(await list()).toEqual([]);

    await getDb(env).execute("UPDATE payment_subscriptions SET status = 'canceled' WHERE id = ?", [
      live.subscriptionId,
    ]);
    // A recurring payment still canceling holds it too, whatever its subscription says.
    await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "canceled",
      changedAt: LONG_AGO,
      recurring: { status: "canceling" },
    });
    expect(await list()).toEqual([]);
    expect(await claim("psar_live")).toBeNull();
  });

  it("names the schedules sharing an authority in every project of the environment", async () => {
    const live = await seedAuthoritySubscription(tenant, {
      authority: AUTHORITY,
      tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      status: "active",
      changedAt: LONG_AGO,
      recurring: { status: "canceling" },
    });
    await canceledSchedule();
    const sharing = () =>
      repo.listRecurringPaymentsSharingAuthority({
        environment: "sandbox",
        subscriptionAuthorityAddress: AUTHORITY,
        excludeRecurringPaymentId: "",
      });
    const expected = [
      {
        id: required(live.recurringPaymentId),
        status: "canceling",
        organization_id: TEST_ORG.id,
        project_id: tenant.projectId,
      },
    ];
    expect(await sharing()).toEqual(expected);

    // A project the caller is not in (archived here, since an org has one active project per
    // environment) still holds the authority.
    await getDb(env).execute("UPDATE projects SET status = 'archived' WHERE id = ?", [
      tenant.projectId,
    ]);
    expect(await sharing()).toEqual(expected);
    expect(
      await repo.listRecurringPaymentsSharingAuthority({
        environment: "production",
        subscriptionAuthorityAddress: AUTHORITY,
        excludeRecurringPaymentId: "",
      })
    ).toEqual([]);
  });

  it("keeps every authority on a wallet while a schedule on it may be about to use one", async () => {
    const { recurringPaymentId } = await canceledSchedule();
    const id = required(recurringPaymentId);
    for (const status of RECURRING_PAYMENT_STATUSES_CLAIMING_AUTHORITY) {
      const claiming = await seedAuthoritySubscription(tenant, {
        authority: OTHER_AUTHORITY,
        tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        status: "pending_authorization",
        changedAt: NOW,
        recurring: { status },
      });
      await getDb(env).execute(
        "UPDATE payment_recurring_payments SET subscription_authority_address = NULL WHERE id = ?",
        [required(claiming.recurringPaymentId)]
      );
      expect(await list()).toEqual([]);
      await getDb(env).execute("DELETE FROM payment_recurring_payments WHERE id = ?", [
        required(claiming.recurringPaymentId),
      ]);
      await getDb(env).execute("DELETE FROM payment_subscriptions WHERE id = ?", [
        claiming.subscriptionId,
      ]);
    }

    // An update moving another recurring payment onto this wallet holds it as well.
    for (const status of IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES) {
      await getDb(env).execute(
        `INSERT INTO payment_recurring_payment_update_attempts (
           id, organization_id, project_id, recurring_payment_id, mode, status, stage,
           new_source_custody_wallet_id)
         VALUES ('rpua_moving', ?, ?, ?, 'replacement', ?, 'authorize_subscription', ?)`,
        [TEST_ORG.id, tenant.projectId, id, status, tenant.custodyWalletId]
      );
      expect(await list()).toEqual([]);
      await getDb(env).execute(
        "UPDATE payment_recurring_payment_update_attempts SET status = 'confirmed' WHERE id = 'rpua_moving'"
      );
    }
    expect(await offered()).toEqual([AUTHORITY]);
  });

  it.each(PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES)(
    "claims an authority only while no collection on it is in flight: %s",
    async (status) => {
      const { subscriptionId, recurringPaymentId } = await canceledSchedule();
      const metadata = {
        source: "automated",
        recurringPaymentId: required(recurringPaymentId),
        initiatedByKeyId: null,
      } satisfies PaymentSubscriptionCollectionAttemptMetadata;
      await getDb(env).execute(
        `INSERT INTO payment_subscription_collection_attempts
           (id, organization_id, project_id, subscription_id, token, amount, due_at, status,
            metadata)
         VALUES (?, ?, ?, ?, ?, '1', ?, ?, ?::jsonb)`,
        [
          `psca_${status}`,
          TEST_ORG.id,
          tenant.projectId,
          subscriptionId,
          WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
          LONG_AGO,
          status,
          JSON.stringify(metadata),
        ]
      );
      const inFlight = IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES.some(
        (candidate) => candidate === status
      );

      expect(await claim(`psar_${status}`)).toEqual(
        inFlight ? null : expect.objectContaining({ status: "processing" })
      );
    }
  );

  it("holds one revoke in flight per authority and offers it again only after a later change", async () => {
    const { subscriptionId } = await canceledSchedule();

    const claimed = required(await claim("psar_first"));
    expect(claimed).toMatchObject({ status: "processing", lease_id: "lease_psar_first" });
    expect(await claim("psar_second")).toBeNull();
    expect(await list()).toEqual([]);

    await repo.finish({
      id: claimed.id,
      leaseId: claimed.lease_id,
      status: "confirmed",
      error: null,
      updatedAt: NOW,
    });
    expect(await list()).toEqual([]);

    // Resumed and canceled again after the revoke: the next cancel's period starts over.
    await getDb(env).execute(
      "UPDATE payment_subscriptions SET canceled_at = ?, updated_at = ? WHERE id = ?",
      ["2026-10-21 12:00:00.001", "2026-10-21 12:00:00.001", subscriptionId]
    );
    const idleBefore = "2026-10-23T12:00:00.000Z";
    expect(await offered(idleBefore)).toEqual([AUTHORITY]);

    // A readable newer timestamp alongside an unreadable change cannot prove freshness.
    const unknown = await canceledSchedule();
    await getDb(env).execute("UPDATE payment_subscriptions SET updated_at = ? WHERE id = ?", [
      "unreadable",
      unknown.subscriptionId,
    ]);
    expect(await offered(idleBefore)).toEqual([]);
    expect(await claim("psar_uncertain", AUTHORITY, { idleBefore })).toBeNull();
  });

  it("requires a readable failed revoke to reach the inclusive retry cutoff", async () => {
    await canceledSchedule();
    const claimed = required(await claim("psar_failed"));
    const storedFailureTime = "2026-10-21 06:00:00.001";
    await repo.finish({
      id: claimed.id,
      leaseId: claimed.lease_id,
      status: "failed",
      error: "refused",
      updatedAt: storedFailureTime,
    });

    expect(await list()).toEqual([]);
    expect(await claim("psar_cooldown")).toBeNull();
    const retryFailedBefore = "2026-10-21T06:00:00.001Z";
    expect(await offered(NOW, retryFailedBefore)).toEqual([AUTHORITY]);

    await getDb(env).execute(
      "UPDATE payment_subscription_authority_revocations SET updated_at = ? WHERE id = ?",
      ["unreadable", claimed.id]
    );
    expect(await offered(NOW, retryFailedBefore)).toEqual([]);
    expect(await claim("psar_unknown_failure", AUTHORITY, { retryFailedBefore })).toBeNull();

    await getDb(env).execute(
      "UPDATE payment_subscription_authority_revocations SET updated_at = ? WHERE id = ?",
      [storedFailureTime, claimed.id]
    );
    expect(await claim("psar_retry", AUTHORITY, { retryFailedBefore })).toMatchObject({
      status: "processing",
    });
  });

  it("refuses an activation, update or resume claim on the wallet while a revoke holds it", async () => {
    await canceledSchedule();
    await canceledSchedule(LONG_AGO, OTHER_AUTHORITY);
    const claimed = required(await claim("psar_guard"));
    const guard = () =>
      getDb(env).transaction((tx) =>
        refuseWhileSubscriptionAuthorityRevokes(tx, {
          projectId: tenant.projectId,
          custodyWalletIds: [tenant.custodyWalletId],
        })
      );

    expect(await repo.hasRevocationHolding({ environment: "sandbox", walletAddress: WALLET })).toBe(
      true
    );
    await expect(guard()).rejects.toMatchObject({ code: "CONFLICT" });
    // Another mint's authority on the wallet can be revoked alongside, and the claim guard waits
    // for both: an activation may not know its mint's authority yet.
    const other = required(await claim("psar_other", OTHER_AUTHORITY));

    for (const revocation of [claimed, other]) {
      await repo.finish({
        id: revocation.id,
        leaseId: revocation.lease_id,
        status: "confirmed",
        error: null,
        updatedAt: NOW,
      });
    }
    const fence = await guard();
    expect(fence).toEqual({
      wallets: [{ walletAddress: WALLET, environment: "sandbox", revocations: 2 }],
    });
    await expect(refuseIfSubscriptionAuthorityRevokedSince(env, fence)).resolves.toBeUndefined();
    // An incident revoke claimed after the claim overtakes it: the claimed work sends no
    // authority setup or subscribe (HOO-2339).
    required(
      await repo.claimRevocationNow({
        id: "psar_incident",
        leaseId: "lease_psar_incident",
        organizationId: TEST_ORG.id,
        projectId: tenant.projectId,
        environment: "sandbox",
        custodyWalletId: tenant.custodyWalletId,
        walletAddress: WALLET,
        tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        subscriptionAuthorityAddress: AUTHORITY,
        now: NOW,
      })
    );
    await expect(refuseIfSubscriptionAuthorityRevokedSince(env, fence)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("dates a confirmed revoke by when it confirmed, not when it was claimed", async () => {
    await canceledSchedule();
    const claimed = required(await claim("psar_confirmed_late"));
    const confirmedAt = "2026-10-21 13:00:00";
    required(
      await repo.finish({
        id: claimed.id,
        leaseId: claimed.lease_id,
        status: "confirmed",
        error: null,
        updatedAt: confirmedAt,
      })
    );
    const confirmedSince = (since: string) =>
      inTimestampSession((transactionRepo) =>
        transactionRepo.hasConfirmedRevocationSince({
          environment: "sandbox",
          subscriptionAuthorityAddress: AUTHORITY,
          since,
        })
      );

    // A cancel that landed after the claim but before the confirm sees the revoke.
    expect(await confirmedSince("2026-10-21T12:30:00.000Z")).toBe(true);
    expect(await confirmedSince("2026-10-21T14:00:00+01:00")).toBe(true);
    expect(await confirmedSince("2026-10-21T13:00:00.001Z")).toBe(false);
    expect(await confirmedSince("unreadable")).toBe(false);
  });

  it("lets only the lease holder save, clear or finish a revoke", async () => {
    await canceledSchedule();
    const claimed = required(await claim("psar_lease"));
    const send = {
      id: claimed.id,
      signature: "sig_saved",
      lastValidBlockHeight: "18446744073709551615",
      updatedAt: NOW,
    };

    expect(await repo.saveSend({ ...send, leaseId: "lease_other" })).toBeNull();
    const saved = required(await repo.saveSend({ ...send, leaseId: claimed.lease_id }));
    expect(saved.last_valid_block_height).toBe("18446744073709551615");
    expect(
      await repo.clearSend({ ...send, leaseId: claimed.lease_id, signature: "sig_other" })
    ).toBe(false);

    // A takeover issues a new lease; the run that held the old one can change nothing.
    await getDb(env).execute(
      "UPDATE payment_subscription_authority_revocations SET updated_at = ? WHERE id = ?",
      ["2026-10-21T12:45:00+01:00", claimed.id]
    );
    const staleInput = {
      environment: "sandbox" as const,
      staleBefore: "2026-10-21T11:45:00.000Z",
      now: NOW,
      limit: 25,
    };
    expect(
      await repo.claimStaleRevocations({ ...staleInput, staleBefore: "2026-10-21T11:44:59.999Z" })
    ).toEqual([]);
    const takeovers = await repo.claimStaleRevocations(staleInput);
    expect(takeovers.map((row) => row.id)).toEqual([claimed.id]);
    const takenOver = required(takeovers[0]);
    expect(takenOver.lease_id).not.toBe(claimed.lease_id);
    expect(await repo.claimStaleRevocations(staleInput)).toEqual([]);
    expect(await repo.clearSend({ ...send, leaseId: claimed.lease_id })).toBe(false);
    expect(
      await repo.finish({
        id: claimed.id,
        leaseId: claimed.lease_id,
        status: "failed",
        error: "late",
        updatedAt: NOW,
      })
    ).toBeNull();
    expect(await repo.clearSend({ ...send, leaseId: takenOver.lease_id })).toBe(true);
  });
});

import assert from "node:assert/strict";
import {
  CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS,
  type CustodyProposalState,
  createCustodyProposalState,
} from "@sdp/types/custody-proposals";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runWithoutDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { createTenantScope, TenantScopeViolationError } from "@/lib/tenant-scope";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedFireblocksTransfer } from "@/test/helpers/fireblocks-transfers";
import { organizationMember, seedOrganizationMembers } from "@/test/helpers/organization-members";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { holdTransaction, untilLockWaiters } from "@/test/helpers/row-locks";
import { seedTestDatabase } from "@/test/mocks/db";
import type {
  CustodyProposalIdentity,
  CustodyProposalsRepository,
} from "./custody-proposals.repository";
import { createPostgresCustodyProposalsRepository } from "./custody-proposals.repository.postgres";
import {
  CUSTODY_PROPOSAL_DISCOVERY_GRACE_MS,
  requestPendingProposalRecovery,
} from "./proposal-recovery.repository";

const ORGANIZATION = { id: "org_custody_proposals", slug: "custody-proposals" };
const FOREIGN_ORGANIZATION = {
  id: "org_custody_proposals_foreign",
  slug: "custody-proposals-foreign",
};
const MEMBER = organizationMember("custody_proposals", "admin");
const FOREIGN_MEMBER = organizationMember("custody_proposals_foreign", "admin");
const PRINCIPAL = { kind: "api_key", apiKeyId: "key_custody_proposals" } as const;
const WALLET_ID = "cwlt_custody_proposals";
const NOW = "2026-11-11T10:00:00.000Z";
const BEFORE = "2026-11-11T09:59:00.000Z";
let projectId: string;
let productionProjectId: string;
let repo: CustodyProposalsRepository;

function identity(transferId: string): CustodyProposalIdentity {
  return { transferId, organizationId: ORGANIZATION.id, projectId };
}

function pendingState(): CustodyProposalState {
  return {
    ...createCustodyProposalState(),
    providerPhase: "pending",
    providerTransactionId: "fireblocks_tx",
    providerStatus: "PENDING_AUTHORIZATION",
    submissionStartedAt: BEFORE,
  };
}

function seedProposal(id: string, seed: { state?: CustodyProposalState; createdAt?: string }) {
  return seedFireblocksTransfer(getDb(env), {
    id,
    organizationId: ORGANIZATION.id,
    projectId,
    custodyWalletId: WALLET_ID,
    principal: PRINCIPAL,
    state: seed.state,
    createdAt: seed.createdAt ?? BEFORE,
  });
}

async function flag(id: string, at = BEFORE): Promise<void> {
  await getDb(env).execute(
    "UPDATE custody_proposals SET recheck_requested_at = ? WHERE payment_transfer_id = ?",
    [at, id]
  );
}

const claimInput = { environment: "sandbox", now: NOW, limit: 50 } as const;

describe("CustodyProposalsRepository", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await seedOrganizationMembers(db, { organization: ORGANIZATION, members: [MEMBER] });
    await seedOrganizationMembers(db, {
      organization: FOREIGN_ORGANIZATION,
      members: [FOREIGN_MEMBER],
    });
    const projects = await seedDefaultProjects(db, {
      organizationId: ORGANIZATION.id,
      createdBy: MEMBER.userId,
      members: [MEMBER.userId],
    });
    projectId = projects.sandbox.id;
    productionProjectId = projects.production.id;
    await seedManagedCustodyWallet(db, {
      organizationId: ORGANIZATION.id,
      projectId,
      provider: "fireblocks",
      id: WALLET_ID,
    });
    repo = createPostgresCustodyProposalsRepository(db);
  });

  it("guards reads and transitions by payment, organization and project", async () => {
    const { proposal } = await seedProposal("tenant", { state: pendingState() });
    for (const other of [
      { ...identity("tenant"), transferId: "other_parent" },
      { ...identity("tenant"), organizationId: FOREIGN_ORGANIZATION.id },
      { ...identity("tenant"), projectId: productionProjectId },
    ]) {
      expect(await repo.getForTransfer(other)).toBeNull();
      expect(
        await repo.transition({
          ...other,
          expectedVersion: proposal.version,
          event: { type: "admission_refused", at: NOW, reason: "revoked", message: "Revoked" },
        })
      ).toBeNull();
    }
    const scoped = createPostgresCustodyProposalsRepository(
      getDb(env),
      createTenantScope({ organizationId: ORGANIZATION.id, projectId })
    );
    await expect(
      scoped.getForTransfer({ ...identity("tenant"), projectId: productionProjectId })
    ).rejects.toBeInstanceOf(TenantScopeViolationError);
    expect(required(await repo.getForTransfer(identity("tenant"))).version).toBe(0);
  });

  it("lets only one concurrent CAS emit effects and keeps refusal immutable", async () => {
    const { proposal } = await seedProposal("cas", { state: pendingState() });
    const results = await Promise.all(
      ["revoked", "grant_removed"].map((reason) =>
        repo.transition({
          ...identity("cas"),
          expectedVersion: proposal.version,
          event: { type: "admission_refused", at: NOW, reason, message: reason },
        })
      )
    );
    const winners = results.filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    const winner = required(winners[0]);
    expect(winner.effects).toContainEqual({ type: "audit", event: "proposal_refused" });
    const after = required(await repo.getForTransfer(identity("cas")));
    expect(after.version).toBe(1);
    expect(required(after.state.refusal).reason).toBe(
      required(winner.proposal.state.refusal).reason
    );
    expect(
      await repo.transition({
        ...identity("cas"),
        expectedVersion: 0,
        event: { type: "cancel_requested", at: NOW },
      })
    ).toBeNull();
  });

  it("keeps repeated refusal unchanged while rejecting a stale version", async () => {
    const { proposal } = await seedProposal("noop_refusal", { state: pendingState() });
    const refused = await repo.transition({
      ...identity("noop_refusal"),
      expectedVersion: proposal.version,
      event: { type: "admission_refused", at: BEFORE, reason: "revoked", message: "Revoked" },
    });
    assert(refused);
    const event = {
      type: "admission_refused",
      at: NOW,
      reason: "grant_removed",
      message: "Grant removed",
    } as const;
    expect(
      await repo.transition({
        ...identity("noop_refusal"),
        expectedVersion: refused.proposal.version,
        event,
      })
    ).toEqual({ proposal: refused.proposal, effects: [] });
    expect(
      await repo.transition({
        ...identity("noop_refusal"),
        expectedVersion: proposal.version,
        event,
      })
    ).toBeNull();
    expect(await repo.getForTransfer(identity("noop_refusal"))).toEqual(refused.proposal);
  });

  it("advances repeated active observations so stale recovery work stays fenced", async () => {
    const { proposal } = await seedProposal("repeated_observation", { state: pendingState() });
    let current = proposal;
    for (const at of [NOW, "2026-11-11T10:00:01.000Z"]) {
      const observed = await repo.transition({
        ...identity("repeated_observation"),
        expectedVersion: current.version,
        event: {
          type: "observed",
          at,
          phase: "pending",
          providerTransactionId: "fireblocks_tx",
          providerStatus: "PENDING_AUTHORIZATION",
          providerSubStatus: null,
        },
      });
      assert(observed);
      expect(observed.effects).toEqual([{ type: "payment_status", status: "processing" }]);
      expect(observed.proposal).toMatchObject({
        version: current.version + 1,
        state: current.state,
        updated_at: at,
      });
      current = observed.proposal;
    }
    expect(await repo.getForTransfer(identity("repeated_observation"))).toEqual(current);
  });

  it("enforces the cancellation cooldown and allows only one concurrent retry", async () => {
    const { proposal } = await seedProposal("cancel_retry", { state: pendingState() });
    const refused = await repo.transition({
      ...identity("cancel_retry"),
      expectedVersion: proposal.version,
      event: { type: "admission_refused", at: NOW, reason: "revoked", message: "Revoked" },
    });
    assert(refused);
    const requested = await repo.transition({
      ...identity("cancel_retry"),
      expectedVersion: refused.proposal.version,
      event: { type: "cancel_requested", at: NOW },
    });
    assert(requested);
    expect(requested.proposal.state.cancelAttempt).toBe(1);
    expect(
      await repo.transition({
        ...identity("cancel_retry"),
        expectedVersion: requested.proposal.version,
        event: { type: "cancel_requested", at: NOW },
      })
    ).toBeNull();
    expect(await repo.getForTransfer(identity("cancel_retry"))).toEqual(requested.proposal);
    const retryAt = new Date(
      Date.parse(NOW) + CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS
    ).toISOString();
    const retries = await Promise.all(
      [1, 2].map(() =>
        repo.transition({
          ...identity("cancel_retry"),
          expectedVersion: requested.proposal.version,
          event: { type: "cancel_requested", at: retryAt },
        })
      )
    );
    expect(retries.filter(Boolean)).toHaveLength(1);
    expect(await repo.getForTransfer(identity("cancel_retry"))).toMatchObject({
      version: requested.proposal.version + 1,
      state: { cancelRequestedAt: retryAt, cancelAttempt: 2 },
    });
  });

  it("rolls back a cancellation attempt identity with its audit transaction", async () => {
    const { proposal } = await seedProposal("attempt_rollback", { state: pendingState() });
    const refused = await repo.transition({
      ...identity("attempt_rollback"),
      expectedVersion: proposal.version,
      event: { type: "admission_refused", at: NOW, reason: "revoked", message: "Revoked" },
    });
    assert(refused);
    await expect(
      getDb(env).transaction(async (tx) => {
        const transactional = createPostgresCustodyProposalsRepository(tx);
        const requested = await transactional.transition({
          ...identity("attempt_rollback"),
          expectedVersion: refused.proposal.version,
          event: { type: "cancel_requested", at: NOW },
        });
        expect(required(requested).proposal.state.cancelAttempt).toBe(1);
        throw new Error("audit write failed");
      })
    ).rejects.toThrow("audit write failed");
    expect(await repo.getForTransfer(identity("attempt_rollback"))).toEqual(refused.proposal);
  });

  it("rolls back the lifecycle CAS with the surrounding payment/audit transaction", async () => {
    const { proposal } = await seedProposal("rollback", { state: pendingState() });
    await expect(
      getDb(env).transaction(async (tx) => {
        const transactional = createPostgresCustodyProposalsRepository(tx);
        const written = await transactional.transition({
          ...identity("rollback"),
          expectedVersion: proposal.version,
          event: { type: "admission_refused", at: NOW, reason: "revoked", message: "Revoked" },
        });
        expect(required(written).proposal.version).toBe(1);
        throw new Error("audit write failed");
      })
    ).rejects.toThrow("audit write failed");
    expect(await repo.getForTransfer(identity("rollback"))).toEqual(proposal);
  });

  it("keeps viewer throttling independent from authority requests and worker scheduling", async () => {
    await seedProposal("viewed", { state: pendingState() });
    await flag("viewed");
    const reads = await Promise.all(
      [1, 2].map(() => repo.claimForPoll({ ...identity("viewed"), now: NOW, polledBefore: BEFORE }))
    );
    expect(reads.filter(Boolean)).toHaveLength(1);
    expect(await repo.getForTransfer(identity("viewed"))).toMatchObject({
      recheck_requested_at: BEFORE,
      last_checked_at: null,
      next_check_at: BEFORE,
    });
    expect((await repo.claimDue(claimInput)).map((row) => row.payment_transfer_id)).toEqual([
      "viewed",
    ]);
    expect(await repo.claimDue(claimInput)).toEqual([]);
  });

  it("holds a fresh unsent payment back from polls and revocations until its creator claims submission", async () => {
    const { transfer } = await seedProposal("mid_create", {
      createdAt: new Date(Date.parse(NOW) - CUSTODY_PROPOSAL_DISCOVERY_GRACE_MS + 1).toISOString(),
    });
    await getDb(env).execute("UPDATE payment_transfers SET created_at = ? WHERE id = ?", [
      "2026-11-11 09:58:00.001",
      transfer.id,
    ]);
    await requestPendingProposalRecovery(getDb(env), {
      organizationId: ORGANIZATION.id,
      projectId,
      principal: PRINCIPAL,
      now: NOW,
    });
    const proposal = required(await repo.getForTransfer(identity(transfer.id)));
    expect(proposal.state.providerPhase).toBe("unsent");
    const [poll, due] = await Promise.all([
      repo.claimForPoll({ ...identity(transfer.id), now: NOW, polledBefore: BEFORE }),
      repo.claimDue(claimInput),
    ]);
    expect(poll).toBeNull();
    expect(due).toEqual([]);
    expect(await repo.getForTransfer(identity(transfer.id))).toEqual(proposal);

    const claimed = await repo.transition({
      ...identity(transfer.id),
      expectedVersion: proposal.version,
      event: { type: "submission_claimed", at: NOW },
    });
    expect(required(claimed).proposal.state.providerPhase).toBe("submitting");
    // Once the creator claims, both observation paths can recover immediately,
    // including a revocation queued while creation was still in progress.
    expect(
      await repo.claimForPoll({ ...identity(transfer.id), now: NOW, polledBefore: BEFORE })
    ).not.toBeNull();
    expect((await repo.claimDue(claimInput)).map((row) => row.payment_transfer_id)).toEqual([
      transfer.id,
    ]);
  });

  it("recovers unsent payments at their original creation grace boundary", async () => {
    const { transfer } = await seedProposal("old_unsent", {
      createdAt: new Date(Date.parse(NOW) - CUSTODY_PROPOSAL_DISCOVERY_GRACE_MS).toISOString(),
    });
    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      await tx.execute("UPDATE payment_transfers SET created_at = ? WHERE id = ?", [
        "2026-11-11T10:58:00+01:00",
        transfer.id,
      ]);
      const transactional = createPostgresCustodyProposalsRepository(tx);
      expect(
        await transactional.claimForPoll({
          ...identity(transfer.id),
          now: NOW,
          polledBefore: BEFORE,
        })
      ).not.toBeNull();
      expect(
        (await transactional.claimDue(claimInput)).map((row) => row.payment_transfer_id)
      ).toEqual([transfer.id]);
    });
  });

  it("holds an unreadable unsent grace clock and claims other due proposals by instant", async () => {
    await seedProposal("unreadable_creation", {});
    await flag("unreadable_creation");
    for (const id of ["older", "at_cutoff", "too_early", "unreadable_check"]) {
      await seedProposal(id, { state: pendingState() });
    }

    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      await tx.execute("UPDATE payment_transfers SET created_at = ? WHERE id = ?", [
        "0000-02-31 00:00:00",
        "unreadable_creation",
      ]);
      for (const [id, nextCheck] of [
        ["older", "2026-11-11T10:59:59.999+01:00"],
        ["at_cutoff", "2026-11-11 10:00:00"],
        ["too_early", "2026-11-11 10:00:00.001"],
        ["unreadable_check", "0000-02-31 00:00:00"],
      ]) {
        await tx.execute(
          "UPDATE custody_proposals SET next_check_at = ? WHERE payment_transfer_id = ?",
          [nextCheck, id]
        );
      }

      const transactional = createPostgresCustodyProposalsRepository(tx);
      const claim = { ...claimInput, limit: 1 };
      expect((await transactional.claimDue(claim)).map((row) => row.payment_transfer_id)).toEqual([
        "older",
      ]);
      expect((await transactional.claimDue(claim)).map((row) => row.payment_transfer_id)).toEqual([
        "at_cutoff",
      ]);
      expect(await transactional.claimDue(claim)).toEqual([]);
    });
  });

  it("requires a readable poll clock strictly before the viewer throttle cutoff", async () => {
    await seedProposal("viewer_cutoff", { state: pendingState() });
    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      const transactional = createPostgresCustodyProposalsRepository(tx);
      const claim = { ...identity("viewer_cutoff"), now: NOW, polledBefore: BEFORE };
      for (const lastPoll of ["2026-11-11 09:59:00", "0000-02-31 00:00:00"]) {
        await tx.execute(
          "UPDATE custody_proposals SET last_polled_at = ? WHERE payment_transfer_id = ?",
          [lastPoll, claim.transferId]
        );
        expect(await transactional.claimForPoll(claim)).toBeNull();
      }
      await tx.execute(
        "UPDATE custody_proposals SET last_polled_at = ? WHERE payment_transfer_id = ?",
        ["2026-11-11T10:58:59.999+01:00", claim.transferId]
      );
      expect(await transactional.claimForPoll(claim)).toMatchObject({ last_polled_at: NOW });
    });
  });

  it("prioritizes revocations but reserves fair progress for ordinary proposals", async () => {
    for (const id of ["a_flag", "b_flag", "c_flag", "d_flag", "z_ordinary"])
      await seedProposal(id, { state: pendingState() });
    for (const id of ["a_flag", "b_flag", "c_flag", "d_flag"]) await flag(id);
    const page = await repo.claimDue({ ...claimInput, limit: 4 });
    expect(page).toHaveLength(4);
    expect(page.filter((row) => row.payment_transfer_id.endsWith("_flag"))).toHaveLength(3);
    expect(required(page.at(-1)).payment_transfer_id).toBe("z_ordinary");
    const remaining = await repo.claimDue(claimInput);
    expect(remaining).toHaveLength(1);
    expect(new Set([...page, ...remaining].map((row) => row.payment_transfer_id)).size).toBe(5);
  });

  it("requeues only the named active proposal while preserving a concurrent authority wake", async () => {
    await seedProposal("retry", { state: pendingState() });
    await seedProposal("terminal_retry", {
      state: { ...pendingState(), providerPhase: "cancelled" },
    });
    await repo.claimDue(claimInput);
    expect(await repo.claimDue(claimInput)).toEqual([]);
    await repo.requestRecheck({
      ...identity("retry"),
      organizationId: FOREIGN_ORGANIZATION.id,
      now: NOW,
    });
    await repo.requestRecheck({ ...identity("retry"), projectId: productionProjectId, now: NOW });
    expect(required(await repo.getForTransfer(identity("retry"))).recheck_requested_at).toBeNull();
    await repo.requestRecheck({ ...identity("retry"), now: BEFORE });
    await repo.requestRecheck({ ...identity("retry"), now: NOW });
    expect(required(await repo.getForTransfer(identity("retry"))).recheck_requested_at).toBe(
      BEFORE
    );
    await repo.requestRecheck({ ...identity("terminal_retry"), now: NOW });
    expect(
      required(await repo.getForTransfer(identity("terminal_retry"))).recheck_requested_at
    ).toBeNull();
    expect((await repo.claimDue(claimInput)).map((row) => row.payment_transfer_id)).toEqual([
      "retry",
    ]);
  });

  it("gives concurrent workers disjoint pages and skips locked proposals", async () => {
    for (const id of ["a", "b", "c", "d", "locked"])
      await seedProposal(id, { state: pendingState() });
    await flag("locked");
    await flag("a");
    const lock = await holdTransaction(getDb(env), async (tx) => {
      await tx.execute(
        "SELECT id FROM custody_proposals WHERE payment_transfer_id = 'locked' FOR UPDATE"
      );
    });
    try {
      const pages = await Promise.all([
        repo.claimDue({ ...claimInput, limit: 2 }),
        repo.claimDue({ ...claimInput, limit: 2 }),
      ]);
      expect(pages.map((rows) => rows.length)).toEqual([2, 2]);
      expect(pages.flatMap((rows) => rows.map((row) => row.payment_transfer_id)).sort()).toEqual([
        "a",
        "b",
        "c",
        "d",
      ]);
    } finally {
      await lock.commit();
    }
  });

  it("preserves a revocation that waits behind an in-flight worker claim", async () => {
    await seedProposal("late_wake", { state: pendingState() });
    const db = getDb(env);
    const lock = await holdTransaction(db, async (tx) => {
      await createPostgresCustodyProposalsRepository(tx).claimDue(claimInput);
    });
    const requested = requestPendingProposalRecovery(db, {
      organizationId: ORGANIZATION.id,
      projectId,
      principal: PRINCIPAL,
      now: BEFORE,
    });
    try {
      await untilLockWaiters(db, { fragment: "SET recheck_requested_at", count: 1 });
    } finally {
      await lock.commit();
    }
    await requested;
    expect(await repo.getForTransfer(identity("late_wake"))).toMatchObject({
      recheck_requested_at: BEFORE,
      last_checked_at: NOW,
    });
    expect((await repo.claimDue(claimInput)).map((row) => row.payment_transfer_id)).toEqual([
      "late_wake",
    ]);
  });

  it("keeps terminal critical alerts outside the active proposal queue", async () => {
    const state = {
      ...pendingState(),
      providerPhase: "completed",
      authorizationState: "committed_after_refusal",
      refusal: { at: BEFORE, reason: "revoked", message: "Revoked" },
    } as const;
    const { proposal } = await seedProposal("completed", { state });
    expect(await repo.claimDue(claimInput)).toEqual([]);
    expect(
      (await repo.listUnalerted({ environment: "sandbox", limit: 10 })).map((row) => row.id)
    ).toEqual([proposal.id]);
    const delivered = await repo.transition({
      ...identity("completed"),
      expectedVersion: proposal.version,
      event: { type: "alert_delivered", at: NOW },
    });
    expect(required(delivered).proposal.state).toMatchObject({
      authorizationState: "refusal_alerted",
      alertedAt: NOW,
    });
    expect(await repo.listUnalerted({ environment: "sandbox", limit: 10 })).toEqual([]);
  });

  it("requires named system authority for the queue and outbox", async () => {
    const scoped = createPostgresCustodyProposalsRepository(
      getDb(env),
      createTenantScope({ organizationId: ORGANIZATION.id, projectId })
    );
    for (const repository of [repo, scoped]) {
      const operations: readonly (() => Promise<unknown>)[] = [
        () => repository.claimDue(claimInput),
        () => repository.requestRecheck({ ...identity("scoped"), now: NOW }),
        () => repository.listUnalerted({ environment: "sandbox", limit: 10 }),
      ];
      for (const operation of operations) {
        await expect(
          runWithTenantDatabaseIdentity({ organizationId: ORGANIZATION.id }, operation)
        ).rejects.toBeInstanceOf(TenantScopeViolationError);
        await expect(runWithoutDatabaseIdentity("proposal-test", operation)).rejects.toBeInstanceOf(
          TenantScopeViolationError
        );
      }
    }
  });
});

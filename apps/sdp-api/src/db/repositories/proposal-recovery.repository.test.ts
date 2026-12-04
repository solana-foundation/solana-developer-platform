import type { PaymentTransferStatus } from "@sdp/types/payments";
import { beforeEach, describe, expect, it } from "vitest";
import { type DatabaseExecutor, getDb } from "@/db/client";
import type { MoneyPrincipal } from "@/lib/money-principal";
import { env } from "@/test/helpers/env";
import { seedFireblocksTransfer, seedFireblocksWallet } from "@/test/helpers/fireblocks-transfers";
import { organizationMember, seedOrganizationMembers } from "@/test/helpers/organization-members";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { requestPendingProposalRecovery } from "./proposal-recovery.repository";

const ORGANIZATION = { id: "org_proposal_recovery", slug: "proposal-recovery" };
const FOREIGN_ORGANIZATION = {
  id: "org_proposal_recovery_foreign",
  slug: "proposal-recovery-foreign",
};
const MEMBER = organizationMember("proposal_recovery", "admin");
const FOREIGN_MEMBER = organizationMember("proposal_recovery_foreign", "admin");
const KEY = { kind: "api_key", apiKeyId: "key_proposal_recovery" } as const;
const NOW = "2026-11-11T10:00:00.000Z";
let sandboxProjectId: string;
let productionProjectId: string;
let foreignProjectId: string;

async function seedTransfer(input: {
  id: string;
  principal: MoneyPrincipal | null;
  projectId?: string;
  organizationId?: string;
  status?: PaymentTransferStatus;
}): Promise<void> {
  const projectId = input.projectId ?? sandboxProjectId;
  await seedFireblocksTransfer(getDb(env), {
    id: input.id,
    organizationId: input.organizationId ?? ORGANIZATION.id,
    projectId,
    custodyWalletId: `cwlt_${projectId}`,
    principal: input.principal,
    initiatedByKeyId: KEY.apiKeyId,
    status: input.status,
    createdAt: NOW,
  });
}

async function queuedIds(db: DatabaseExecutor = getDb(env)): Promise<string[]> {
  const rows = await db.queryMany<{ id: string }>(
    "SELECT payment_transfer_id AS id FROM custody_proposals WHERE recheck_requested_at IS NOT NULL ORDER BY payment_transfer_id"
  );
  return rows.map((row) => row.id);
}

describe("requestPendingProposalRecovery", () => {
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
    sandboxProjectId = projects.sandbox.id;
    productionProjectId = projects.production.id;
    const foreignProjects = await seedDefaultProjects(db, {
      organizationId: FOREIGN_ORGANIZATION.id,
      createdBy: FOREIGN_MEMBER.userId,
      members: [FOREIGN_MEMBER.userId],
    });
    foreignProjectId = foreignProjects.sandbox.id;
    for (const [organizationId, createdBy, projectId] of [
      [ORGANIZATION.id, MEMBER.userId, sandboxProjectId],
      [ORGANIZATION.id, MEMBER.userId, productionProjectId],
      [FOREIGN_ORGANIZATION.id, FOREIGN_MEMBER.userId, foreignProjectId],
    ] as const) {
      await seedFireblocksWallet(db, {
        organizationId,
        projectId,
        createdBy,
        custodyWalletId: `cwlt_${projectId}`,
      });
    }
  });

  it("queues only the exact effective principal in the requested project", async () => {
    await seedTransfer({ id: "matching", principal: KEY });
    await seedTransfer({ id: "other_project", principal: KEY, projectId: productionProjectId });
    await seedTransfer({
      id: "other_organization",
      principal: KEY,
      organizationId: FOREIGN_ORGANIZATION.id,
      projectId: foreignProjectId,
    });
    await seedTransfer({ id: "different_key", principal: { ...KEY, apiKeyId: "key_other" } });
    await seedTransfer({ id: "member", principal: { kind: "member", userId: KEY.apiKeyId } });
    await seedTransfer({ id: "audit_key_only", principal: null });
    await seedTransfer({ id: "confirmed", principal: KEY, status: "confirmed" });
    await seedTransfer({ id: "failed", principal: KEY, status: "failed" });

    await requestPendingProposalRecovery(getDb(env), {
      organizationId: ORGANIZATION.id,
      projectId: sandboxProjectId,
      principal: KEY,
      now: NOW,
    });

    expect(await queuedIds()).toEqual(["matching"]);
  });

  it("queues member transfers across projects without treating their keys or mandates as theirs", async () => {
    const principal = { kind: "member", userId: MEMBER.userId } as const;
    await seedTransfer({ id: "member_sandbox", principal });
    await seedTransfer({ id: "member_production", principal, projectId: productionProjectId });
    await seedTransfer({ id: "api_key", principal: KEY });
    await seedTransfer({
      id: "mandate",
      principal: { kind: "mandate", recurringPaymentId: MEMBER.userId },
    });
    await seedTransfer({
      id: "payment_request",
      principal: { kind: "payment_request", paymentRequestId: MEMBER.userId },
    });

    await requestPendingProposalRecovery(getDb(env), {
      organizationId: ORGANIZATION.id,
      principal,
      now: NOW,
    });

    expect(await queuedIds()).toEqual(["member_production", "member_sandbox"]);
  });

  it("rolls the enqueue back with its authority transaction", async () => {
    await seedTransfer({ id: "transaction", principal: KEY });
    await expect(
      getDb(env).transaction(async (tx) => {
        await requestPendingProposalRecovery(tx, {
          organizationId: ORGANIZATION.id,
          principal: KEY,
          now: NOW,
        });
        expect(await queuedIds(tx)).toEqual(["transaction"]);
        throw new Error("authority transaction rolled back");
      })
    ).rejects.toThrow("authority transaction rolled back");
    expect(await queuedIds()).toEqual([]);
  });

  it("preserves a new request after a worker claim even when its timestamp is older", async () => {
    await seedTransfer({ id: "racing", principal: KEY });
    const db = getDb(env);
    const checkedAt = "2026-11-11T10:01:00.000Z";
    await requestPendingProposalRecovery(db, {
      organizationId: ORGANIZATION.id,
      principal: KEY,
      now: NOW,
    });
    await db.execute(
      `UPDATE custody_proposals SET recheck_requested_at = NULL, last_checked_at = ?
        WHERE payment_transfer_id = 'racing'`,
      [checkedAt]
    );
    await requestPendingProposalRecovery(db, {
      organizationId: ORGANIZATION.id,
      principal: KEY,
      now: NOW,
    });
    expect(
      await db.queryOne(
        `SELECT cp.recheck_requested_at, cp.last_checked_at,
              pt.initiated_by_principal, pt.status, pt.updated_at
         FROM payment_transfers pt JOIN custody_proposals cp ON cp.payment_transfer_id = pt.id
         WHERE pt.id = 'racing'`
      )
    ).toEqual({
      recheck_requested_at: NOW,
      last_checked_at: checkedAt,
      initiated_by_principal: KEY,
      status: "processing",
      updated_at: NOW,
    });
  });
});

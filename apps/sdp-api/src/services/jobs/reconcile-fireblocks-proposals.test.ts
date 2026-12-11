import { runInClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { PaymentTransferStatus } from "@sdp/types/payments";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithDatabaseIdentity } from "@/db/identity";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import { FireblocksReconciliationRepository } from "@/db/repositories/fireblocks-reconciliation.repository";
import * as events from "@/runtime/money-path-events";
import { systemProposalLedger } from "@/services/jobs/proposal-recovery-ledger";
import * as transfers from "@/services/payments/fireblocks-transfer";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { env } from "@/test/helpers/env";
import {
  seedFireblocksTransfer,
  seedFireblocksWallet,
  TEST_FIREBLOCKS_INTENT,
} from "@/test/helpers/fireblocks-transfers";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { reconcileFireblocksProposals } from "./reconcile-fireblocks-proposals";

const org = "org_fireblocks_queue";
const projects = {
  sandbox: "prj_fireblocks_queue_sandbox",
  production: "prj_fireblocks_queue_production",
} as const;
const wallets = {
  sandbox: "cwlt_queue_sandbox",
  production: "cwlt_queue_production",
} as const satisfies Record<SdpEnvironment, string>;
const old = "2026-01-01T00:00:00.000Z";
const db = () => getDb(env);
const queue = () => new FireblocksReconciliationRepository(db());
const signing = () =>
  new FireblocksProposalsRepository(db(), { organizationId: org, projectId: projects.sandbox });
const run = () =>
  runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    reconcileFireblocksProposals(env)
  );

async function seedTransfers(
  count: number,
  environment: SdpEnvironment,
  status: PaymentTransferStatus
) {
  for (let n = 1; n <= count; n++) {
    await seedFireblocksTransfer(db(), {
      id: `${environment}_${status}_${n}`,
      organizationId: org,
      projectId: projects[environment],
      custodyWalletId: wallets[environment],
      status,
      createdAt: old,
    });
  }
}

function seedSigningProposal(): Promise<string> {
  return signing().create({
    connectionId: `cconn_${wallets.sandbox}`,
    walletId: `fb_${TEST_FIREBLOCKS_INTENT.vaultAccountId}`,
    accountFingerprint: TEST_FIREBLOCKS_INTENT.accountFingerprint,
    sourceAddress: TEST_SOLANA_ADDRESSES.wallet1,
    operation: "PROGRAM_CALL",
    assetId: TEST_FIREBLOCKS_INTENT.assetId,
    movement: "recurring.collect",
    deadline: new Date(Date.now() + 75_000).toISOString(),
    requestId: null,
  });
}

function sandboxIdentity(transferId: string) {
  return { transferId, organizationId: org, projectId: projects.sandbox };
}

beforeEach(async () => {
  await seedTestDatabase(env);
  await db().execute(
    "INSERT INTO organizations (id, name, slug, status) VALUES (?, 'Queue', 'fireblocks-queue', 'active')",
    [org]
  );
  await db().execute(
    "INSERT INTO users (id, email, email_verified, status) VALUES ('usr_queue', 'queue@example.com', 1, 'active')"
  );
  await seedDefaultProjects(db(), {
    organizationId: org,
    createdBy: "usr_queue",
    members: [],
    ids: projects,
  });
  for (const environment of ["sandbox", "production"] as const) {
    await seedFireblocksWallet(db(), {
      organizationId: org,
      projectId: projects[environment],
      createdBy: "usr_queue",
      custodyWalletId: wallets[environment],
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe("Fireblocks reconciliation queue", () => {
  it("counts exactly the pending candidate set, by environment, across both proposal kinds", async () => {
    await seedTransfers(2, "sandbox", "processing");
    await seedTransfers(3, "production", "processing");
    await seedTransfers(1, "sandbox", "confirmed");
    const signingId = await seedSigningProposal();
    const finishedId = await seedSigningProposal();
    expect(
      await signing().observe(finishedId, {
        providerId: "fb_finished",
        phase: "signed",
        providerStatus: "SIGNED",
      })
    ).toBe(true);
    const selected = await queue().list("sandbox", 100);
    const stats = await queue().stats("sandbox", Date.now());
    expect(selected.map((row) => row.id).sort()).toEqual(
      [signingId, "sandbox_processing_1", "sandbox_processing_2"].sort()
    );
    expect(stats).toMatchObject({ pending: 3, transfers: 2, signing: 1 });
    expect(stats.oldestUnpolledAgeMs).toBeGreaterThan(180_000);
    expect((await queue().stats("production", Date.now())).pending).toBe(3);
    await expect(
      runWithDatabaseIdentity({ kind: "tenant", organizationId: org }, () =>
        queue().list("sandbox", 100)
      )
    ).rejects.toThrow("system-only");
  });

  it("rotates a 500-row backlog in five bounded visits, without expiring approvals", async () => {
    await seedTransfers(500, "sandbox", "processing");
    let active = 0;
    let maximumActive = 0;
    const visited: string[] = [];
    vi.spyOn(transfers, "pollFireblocksTransfer").mockImplementation(async (_env, ledger, row) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      try {
        const claimed = await ledger.proposals.claimForPoll({
          transferId: row.id,
          organizationId: org,
          projectId: projects.sandbox,
          now: new Date().toISOString(),
          polledBefore: new Date(Date.now() - 15_000).toISOString(),
        });
        if (!claimed) throw new Error("Duplicate queue visit");
        visited.push(row.id);
        return { row, polled: true };
      } finally {
        active--;
      }
    });
    const log = vi.spyOn(events, "logEvent");
    for (let tick = 0; tick < 5; tick++) await run();
    expect(visited).toHaveLength(500);
    expect(new Set(visited).size).toBe(500);
    expect(maximumActive).toBe(5);
    expect((await queue().stats("sandbox", Date.now())).pending).toBe(500);
    expect(log).toHaveBeenLastCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_fireblocks_reconciliation_tick",
        environment: "sandbox",
        pending: 500,
        selected: 100,
        polled: 100,
        skipped: 0,
        failed: 0,
        duration_ms: expect.any(Number),
      })
    );
  });

  it("rotates the queue and measures freshness by the proposal's poll clock", async () => {
    await seedTransfers(2, "sandbox", "processing");
    const ledger = systemProposalLedger(env);
    for (const [transferId, now] of [
      ["sandbox_processing_2", "2026-01-03T00:00:00.000Z"],
      ["sandbox_processing_1", "2026-01-04T00:00:00.000Z"],
    ] as const) {
      expect(
        await ledger.proposals.claimForPoll({
          ...sandboxIdentity(transferId),
          now,
          polledBefore: old,
        })
      ).not.toBeNull();
    }
    expect((await queue().list("sandbox", 100)).map((candidate) => candidate.id)).toEqual([
      "sandbox_processing_2",
      "sandbox_processing_1",
    ]);
    expect(await queue().stats("sandbox", Date.parse("2026-01-05T00:00:00.000Z"))).toMatchObject({
      pending: 2,
      oldestUnpolledAgeMs: 172_800_000,
    });
    expect(
      required(await ledger.repo.getTransferById(sandboxIdentity("sandbox_processing_1")))
        .updated_at
    ).toBe(old);
  });

  it("orders the hot queue and measures backlog age by mixed UTC and offset clocks", async () => {
    await seedTransfers(3, "sandbox", "processing");
    for (const [id, clock] of [
      ["sandbox_processing_1", "2026-01-03T02:00:00+02:00"],
      ["sandbox_processing_2", "2026-01-03 01:00:00"],
      ["sandbox_processing_3", "0000-02-31 00:00:00"],
    ]) {
      await db().execute(
        "UPDATE custody_proposals SET last_polled_at = ? WHERE payment_transfer_id = ?",
        [clock, id]
      );
    }
    // The throttle cannot release for the third row, so it leaves the first two
    // eligible for the small batch.
    expect((await queue().list("sandbox", 2)).map((candidate) => candidate.id)).toEqual([
      "sandbox_processing_1",
      "sandbox_processing_2",
    ]);
    expect(await queue().stats("sandbox", Date.parse("2026-01-05T00:00:00.000Z"))).toMatchObject({
      pending: 3,
      oldestUnpolledAgeMs: 4 * 86_400_000,
    });
  });

  it("reports row failures, continues the batch, and fails the cron instead of reporting healthy", async () => {
    await seedTransfers(3, "sandbox", "processing");
    vi.spyOn(transfers, "pollFireblocksTransfer")
      .mockRejectedValueOnce(new Error("Provider offline"))
      .mockImplementation(async (_env, _repo, row) => ({ row, polled: true }));
    const log = vi.spyOn(events, "logEvent");
    await expect(run()).rejects.toThrow("Fireblocks proposal reconciliation failed");
    expect(transfers.pollFireblocksTransfer).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenLastCalledWith(
      "error",
      expect.objectContaining({ failed: 1, polled: 2, pending: 3 })
    );
  });

  it("records a lease skip separately from a provider failure", async () => {
    await seedTransfers(1, "sandbox", "processing");
    vi.spyOn(transfers, "pollFireblocksTransfer").mockImplementation(async (_env, _repo, row) => ({
      row,
      polled: false,
    }));
    const log = vi.spyOn(events, "logEvent");
    await run();
    expect(log).toHaveBeenLastCalledWith(
      "info",
      expect.objectContaining({ selected: 1, polled: 0, skipped: 1, failed: 0 })
    );
  });

  it("never fabricates a drained backlog when the stats query fails", async () => {
    vi.spyOn(FireblocksReconciliationRepository.prototype, "stats").mockRejectedValue(
      new Error("Database unavailable")
    );
    const log = vi.spyOn(events, "logEvent");
    await expect(run()).rejects.toThrow("Database unavailable");
    expect(
      log.mock.calls.some(([, event]) => event.event === "sdp_api_fireblocks_reconciliation_tick")
    ).toBe(false);
  });

  it("shares the native and signing leases across overlapping pollers", async () => {
    await seedTransfers(1, "sandbox", "processing");
    const ledger = systemProposalLedger(env);
    const claim = () =>
      ledger.proposals.claimForPoll({
        ...sandboxIdentity("sandbox_processing_1"),
        now: new Date().toISOString(),
        polledBefore: old,
      });
    expect((await Promise.all([claim(), claim()])).filter(Boolean)).toHaveLength(1);
    const signingId = await seedSigningProposal();
    expect(
      (await Promise.all([signing().claimPoll(signingId), signing().claimPoll(signingId)])).filter(
        Boolean
      )
    ).toHaveLength(1);
  });
});

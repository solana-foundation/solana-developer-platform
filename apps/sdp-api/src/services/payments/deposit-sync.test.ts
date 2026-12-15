/**
 * The deposit sync against Postgres (ADR 0015), with the chain mocked: what it records, what it
 * leaves to SDP operations, how a scan resumes, and that a lost lease commits nothing.
 */

import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { getBase58Decoder } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { createPostgresUnifiedTransactionsRepository } from "@/db/repositories/unified-transactions.repository.postgres";
import {
  DEPOSIT_SYNC_WANTED_CHANNEL,
  depositSyncWantedSchema,
  listenOnWalletChannel,
} from "@/db/wallet-watch-notifications";
import type { ObservedMovement } from "@/routes/payments/transfers/observed-transfers";
import { inSandboxScope, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { createFakeChain, installFakeChain, observedRow } from "@/test/helpers/deposit-sync-chain";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import {
  createDepositSyncsRepository,
  DEPOSIT_SYNC_LIMITS,
  requestDepositSync,
  syncClaimedWallet,
  toDeposit,
} from "./deposit-sync";

const chain = createFakeChain("no-body");

const ORG = "org_deposit_sync";
const PROJECT = `prj_${ORG}`;
const USER = "usr_deposit_sync";
const WALLET_ADDRESS = "AMX5b8Rwt5yZd3Zdyfa7QcL6BYvLPS1uUqZGVRbe6DoC";
const SENDER = "C8gNHiN7huZr5g6foxuPZqPh2kbQHiGQUDkhcnL7CFzk";
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

function sig(n: number): string {
  const bytes = new Uint8Array(64);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  bytes[63] = 7;
  return getBase58Decoder().decode(bytes);
}

let walletId = "";
let custodyWalletId = "";

function deposit(
  signature: string,
  position: string,
  amount = "5",
  token: string = USDC
): ObservedMovement {
  return {
    position,
    row: observedRow({
      walletId,
      signature,
      sourceAddress: SENDER,
      destinationAddress: WALLET_ADDRESS,
      token,
      amount,
      direction: "inbound",
    }),
  };
}

function setHistory(signatures: string[]): void {
  chain.history.set(
    WALLET_ADDRESS,
    signatures.map((signature, index) => ({ signature, err: null, slot: BigInt(1000 - index) }))
  );
}

async function syncOnce(): Promise<void> {
  const repo = createDepositSyncsRepository(env);
  const claim = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    repo.claimWallet({
      environment: "sandbox",
      custodyWalletId,
      leaseMs: 60_000,
      dueBeforeMs: null,
    })
  );
  if (claim === null) throw new Error("wallet not claimed");
  await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    inSandboxScope(() => syncClaimedWallet(repo, claim))
  );
}

/** As if `resumeAfterMs` had passed: a part-read wallet may be claimed again. */
async function afterResumeDelay(): Promise<void> {
  await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    getDb(env).execute(
      "UPDATE wallet_deposit_syncs SET retry_at = now() WHERE custody_wallet_id = ?",
      [custodyWalletId]
    )
  );
}

async function syncRow() {
  return runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    getDb(env).queryOne<{
      status: string;
      failures: number;
      scan: object;
      synced_at: string | null;
      resumes_in_ms: number | null;
    }>(
      `SELECT status, failures, scan, synced_at,
              (EXTRACT(EPOCH FROM retry_at - now()) * 1000)::integer AS resumes_in_ms
         FROM wallet_deposit_syncs WHERE custody_wallet_id = ?`,
      [custodyWalletId]
    )
  );
}

async function recordedDeposits(): Promise<{ id: string; signature: string; amount: string }[]> {
  return runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    getDb(env).queryMany(
      `SELECT id, signature, amount FROM payment_transfers
        WHERE custody_wallet_id = ? AND observed_at IS NOT NULL ORDER BY instruction_index, inner_instruction_index`,
      [custodyWalletId]
    )
  );
}

beforeEach(async () => {
  chain.history.clear();
  chain.movements.clear();
  chain.missingOnce.clear();
  chain.tokenAccounts = [];
  chain.signatureCalls = 0;
  chain.bodyReads = 0;
  installFakeChain(chain);
  const db = getDb(env);
  await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
    await db.execute(
      `INSERT INTO users (id, email, email_verified, status)
       VALUES (?, 'deposits@example.com', 1, 'active') ON CONFLICT (id) DO NOTHING`,
      [USER]
    );
    await db.execute(
      `INSERT INTO organizations (id, name, slug, tier, status)
       VALUES (?, ?, ?, 'individual', 'active') ON CONFLICT (id) DO NOTHING`,
      [ORG, ORG, ORG]
    );
    await seedDefaultProjects(db, {
      organizationId: ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
    await db.execute("DELETE FROM payment_transfers WHERE organization_id = ?", [ORG]);
    await db.execute("DELETE FROM wallet_deposit_syncs WHERE organization_id = ?", [ORG]);
    await db.execute("DELETE FROM custody_wallets WHERE organization_id = ?", [ORG]);
    const { wallet } = await seedManagedCustodyWallet(db, {
      organizationId: ORG,
      projectId: PROJECT,
      provider: "local",
      publicKey: WALLET_ADDRESS,
    });
    walletId = wallet.walletId;
    custodyWalletId = wallet.id;
  });
});

describe("deposit sync", () => {
  installClusterRpcStub();
  it("records each inbound movement once, two identical transfers included", async () => {
    const tx = sig(1);
    setHistory([tx, sig(2)]);
    chain.movements.set(tx, [deposit(tx, "0"), deposit(tx, "1"), deposit(tx, "2.0", "1")]);
    chain.movements.set(sig(2), [
      { ...deposit(sig(2), "0"), row: { ...deposit(sig(2), "0").row, direction: "outbound" } },
    ]);

    await syncOnce();
    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["5", "5", "1"]);
  });

  it("reads only signatures newer than the last finished one", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), [deposit(sig(1), "0")]);
    await syncOnce();

    setHistory([sig(3), sig(1)]);
    chain.movements.set(sig(3), [deposit(sig(3), "0", "7")]);
    chain.movements.delete(sig(1));
    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount).sort()).toEqual(["5", "7"]);
  });

  it("leaves a transaction an SDP operation owns to that operation", async () => {
    const tx = sig(4);
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           created_at, updated_at)
         VALUES ('xfr_sdp_send', ?, ?, ?, ?, ?, ?, ?, '5', 'transfer', 'outbound', 'finalized', ?,
           sdp_iso_now(), sdp_iso_now())`,
        [ORG, PROJECT, custodyWalletId, walletId, WALLET_ADDRESS, SENDER, USDC, tx]
      )
    );
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0")]);

    await syncOnce();

    expect(await recordedDeposits()).toEqual([]);
  });

  it("records a deposit only in a well-known token or one the project deals in", async () => {
    const SPAM = "Spam1111111111111111111111111111111111111111";
    const ISSUED = "Issued11111111111111111111111111111111111111";
    const PAID_OUT = "PaidOut1111111111111111111111111111111111111";
    await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const db = getDb(env);
      await db.execute(
        `INSERT INTO issued_tokens (id, project_id, organization_id, mint_address, name, symbol,
           decimals, status, created_by)
         VALUES ('tok_deposit_sync', ?, ?, ?, 'Issued', 'ISS', 6, 'active', ?)
         ON CONFLICT (id) DO NOTHING`,
        [PROJECT, ORG, ISSUED, USER]
      );
      // A payout in a token of its own, in another transaction: the project deals in it.
      await db.execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           created_at, updated_at)
         VALUES ('xfr_payout', ?, ?, ?, ?, ?, ?, ?, '1', 'transfer', 'outbound', 'finalized', ?,
           sdp_iso_now(), sdp_iso_now())`,
        [ORG, PROJECT, custodyWalletId, walletId, WALLET_ADDRESS, SENDER, PAID_OUT, sig(99)]
      );
    });
    const tx = sig(5);
    setHistory([tx]);
    chain.movements.set(tx, [
      deposit(tx, "0", "1", SPAM),
      deposit(tx, "1", "2", ISSUED),
      deposit(tx, "2", "3", PAID_OUT),
      deposit(tx, "3", "4"),
    ]);

    await syncOnce();

    // The unknown token is left out; the wallet's balance and live activity still show it.
    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["2", "3", "4"]);
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute("DELETE FROM issued_tokens WHERE id = 'tok_deposit_sync'")
    );
  });

  it("deletes a recorded deposit once an operation records its transaction", async () => {
    const tx = sig(5);
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0")]);
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(1);

    await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      await getDb(env).execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           created_at, updated_at)
         VALUES ('xfr_late_op', ?, ?, ?, ?, ?, ?, ?, '5', 'onramp', 'inbound', 'completed', ?,
           sdp_iso_now(), sdp_iso_now())`,
        [ORG, PROJECT, custodyWalletId, walletId, SENDER, WALLET_ADDRESS, USDC, tx]
      );
      await getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET synced_at = NULL WHERE custody_wallet_id = ?",
        [custodyWalletId]
      );
    });
    await syncOnce();

    expect(await recordedDeposits()).toEqual([]);
  });

  it("resumes a long interval where it stopped and only then moves the checkpoint", async () => {
    const pages = DEPOSIT_SYNC_LIMITS.pagesPerAddress;
    const count = DEPOSIT_SYNC_LIMITS.pageSize * pages + 5;
    // A wallet already synced through `old`, then `count` new signatures arrive.
    const old = sig(9_000);
    setHistory([old]);
    chain.movements.set(old, []);
    await syncOnce();
    const fresh = Array.from({ length: count }, (_, index) => sig(index + 10));
    setHistory([...fresh, old]);
    for (const signature of fresh) chain.movements.set(signature, [deposit(signature, "0")]);

    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(DEPOSIT_SYNC_LIMITS.pageSize * pages);
    const state = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryOne<{ scan: Record<string, { until: string; upper: string | null }> }>(
        "SELECT scan FROM wallet_deposit_syncs WHERE custody_wallet_id = ?",
        [custodyWalletId]
      )
    );
    expect(state?.scan[WALLET_ADDRESS]).toMatchObject({ until: old, upper: fresh[0] });
    expect((await syncRow())?.status).toBe("reading");

    await afterResumeDelay();
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(count);
    expect((await syncRow())?.status).toBe("read");
  });

  it("commits nothing once another worker holds the wallet", async () => {
    setHistory([sig(6)]);
    chain.movements.set(sig(6), [deposit(sig(6), "0")]);
    const repo = createDepositSyncsRepository(env);
    const claim = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    if (claim === null) throw new Error("wallet not claimed");
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET lease_token = 'other', lease_until = now() + interval '1 minute'",
        []
      )
    );

    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      inSandboxScope(() => syncClaimedWallet(repo, claim))
    );

    expect(await recordedDeposits()).toEqual([]);
  });

  it("waits at a transaction body the node does not have yet, without backing off", async () => {
    setHistory([sig(7)]);
    await syncOnce();

    expect(await recordedDeposits()).toEqual([]);
    const row = await syncRow();
    // A partial sync: nothing recorded past the gap, no failure, reading, and due again within
    // seconds rather than after a backoff. Its deposits read as updating meanwhile.
    expect(row).toMatchObject({ status: "reading", failures: 0, scan: {}, synced_at: null });
    expect(row?.resumes_in_ms).toBeLessThanOrEqual(DEPOSIT_SYNC_LIMITS.resumeAfterMs);

    await afterResumeDelay();
    chain.movements.set(sig(7), [deposit(sig(7), "0")]);
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(1);
  });

  it("gives a wallet to one worker when the cron and a chain wake claim it at once", async () => {
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    await system(() =>
      requestDepositSync(repo, {
        organizationId: ORG,
        projectId: PROJECT,
        custodyWalletId: undefined,
      })
    );

    const claims = await Promise.all([
      system(() =>
        repo.claimWallet({
          environment: "sandbox",
          custodyWalletId,
          leaseMs: 60_000,
          dueBeforeMs: null,
        })
      ),
      system(() =>
        repo.claimWallet({
          environment: "sandbox",
          custodyWalletId,
          leaseMs: 60_000,
          dueBeforeMs: null,
        })
      ),
      system(() =>
        repo.claimDue({
          environment: "sandbox",
          wantedSinceMs: 60_000,
          staleBeforeMs: 60_000,
          leaseMs: 60_000,
          limit: 10,
        })
      ),
    ]);

    const holders = [claims[0], claims[1], ...claims[2]].filter((claim) => claim !== null);
    expect(holders).toHaveLength(1);
  });

  it("says a project's deposits are updating until each wanted wallet has synced", async () => {
    const repo = createDepositSyncsRepository(env);
    const ask = () =>
      runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        requestDepositSync(repo, {
          organizationId: ORG,
          projectId: PROJECT,
          custodyWalletId: undefined,
        })
      );
    expect(await ask()).toEqual({ status: "updating", syncedAt: null });

    setHistory([]);
    await syncOnce();

    const after = await ask();
    expect(after.status).toBe("current");
    expect(after.syncedAt).toMatch(/Z$/);
  });

  it("names a due wallet on the worker channel, and stays current between syncs", async () => {
    const repo = createDepositSyncsRepository(env);
    const received: string[][] = [];
    const listener = listenOnWalletChannel(
      env,
      DEPOSIT_SYNC_WANTED_CHANNEL,
      depositSyncWantedSchema,
      {
        received: (payload) => received.push(payload.walletIds),
        failed: () => undefined,
      }
    );
    try {
      await vi.waitFor(() => expect(listener.connected()).toBe(true));
      const ask = () =>
        runWithSystemDatabaseIdentity("test:deposit-sync", () =>
          requestDepositSync(repo, {
            organizationId: ORG,
            projectId: PROJECT,
            custodyWalletId: undefined,
          })
        );
      await ask();
      await vi.waitFor(() => expect(received).toEqual([[custodyWalletId]]));

      // Synced 90 s ago: due again, so named again, but still read as current.
      await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        getDb(env).execute(
          "UPDATE wallet_deposit_syncs SET status = 'read', synced_at = now() - interval '90 seconds' WHERE custody_wallet_id = ?",
          [custodyWalletId]
        )
      );
      expect((await ask()).status).toBe("current");
      await vi.waitFor(() => expect(received).toHaveLength(2));

      // Synced just now: nothing to wake.
      await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        getDb(env).execute(
          "UPDATE wallet_deposit_syncs SET synced_at = now() WHERE custody_wallet_id = ?",
          [custodyWalletId]
        )
      );
      await ask();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(received).toHaveLength(2);
    } finally {
      await listener.stop();
    }
  });

  it("lets a read's wake skip a wallet that just synced, but not a chain change's", async () => {
    setHistory([]);
    await syncOnce();
    const repo = createDepositSyncsRepository(env);
    const claim = (dueBeforeMs: number | null) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        repo.claimWallet({ environment: "sandbox", custodyWalletId, leaseMs: 60_000, dueBeforeMs })
      );

    expect(await claim(60_000)).toBeNull();
    expect(await claim(null)).not.toBeNull();
  });

  it("marks a large project's wallets in turn, least recently synced first", async () => {
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const { wallet: second } = await system(() =>
      seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
      })
    );
    const mark = () =>
      system(() =>
        repo.markWanted({
          organizationId: ORG,
          projectId: PROJECT,
          custodyWalletId: undefined,
          staleBeforeMs: 60_000,
          currentWithinMs: 120_000,
          maxWallets: 1,
        })
      );
    const wanted = () =>
      system(() =>
        getDb(env).queryMany<{ custody_wallet_id: string }>(
          "SELECT custody_wallet_id FROM wallet_deposit_syncs WHERE project_id = ? ORDER BY wanted_at DESC",
          [PROJECT]
        )
      );
    await mark();
    const first = (await wanted())[0]?.custody_wallet_id;
    await system(() =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET synced_at = now() WHERE custody_wallet_id = ?",
        [first]
      )
    );
    await mark();
    expect((await wanted()).map((row) => row.custody_wallet_id).sort()).toEqual(
      [custodyWalletId, second.id].sort()
    );
  });

  it("names many due wallets in notifications small enough for Postgres", async () => {
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    // 120 wallets: their ids in one payload would pass the 8000-byte NOTIFY limit.
    for (let index = 0; index < 119; index++) {
      await system(() =>
        seedManagedCustodyWallet(getDb(env), {
          organizationId: ORG,
          projectId: PROJECT,
          provider: "local",
        })
      );
    }
    const received: string[][] = [];
    const listener = listenOnWalletChannel(
      env,
      DEPOSIT_SYNC_WANTED_CHANNEL,
      depositSyncWantedSchema,
      {
        received: (payload) => received.push(payload.walletIds),
        failed: () => undefined,
      }
    );
    try {
      await vi.waitFor(() => expect(listener.connected()).toBe(true));
      const repo = createDepositSyncsRepository(env);
      const state = await system(() =>
        requestDepositSync(repo, {
          organizationId: ORG,
          projectId: PROJECT,
          custodyWalletId: undefined,
        })
      );

      expect(state.status).toBe("updating");
      await vi.waitFor(() => expect(received.flat()).toHaveLength(120));
      expect(new Set(received.flat()).size).toBe(120);
      expect(Math.max(...received.map((batch) => batch.length))).toBeLessThanOrEqual(50);
    } finally {
      await listener.stop();
    }
  });

  it("refuses a claim whose saved scan it cannot read, rather than starting the scan over", async () => {
    setHistory([]);
    await syncOnce();
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        `UPDATE wallet_deposit_syncs SET scan = '{"${WALLET_ADDRESS}": {"until": 7}}'::jsonb
          WHERE custody_wallet_id = ?`,
        [custodyWalletId]
      )
    );

    await expect(syncOnce()).rejects.toThrow();
  });

  it("lists a recorded deposit in the ledger as a Payments deposit", async () => {
    setHistory([sig(8)]);
    chain.movements.set(sig(8), [deposit(sig(8), "0")]);
    await syncOnce();

    const listed = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      createPostgresUnifiedTransactionsRepository(getDb(env)).list({
        organizationId: ORG,
        projectId: PROJECT,
        modules: ["payments"],
        paymentKinds: ["deposit"],
        excludedRampProviders: [],
        limit: 10,
      })
    );
    expect(listed.rows).toEqual([
      expect.objectContaining({
        module: "payments",
        kind: "deposit",
        signature: sig(8),
        amount: "5",
      }),
    ]);
    expect(listed.rows[0]?.id).toMatch(/^xfr_/);
    expect(listed.rows[0]?.id).not.toMatch(/^xfr_observed_/);
  });
});

describe("toDeposit", () => {
  it("keeps the outer and inner instruction of a movement into the wallet", () => {
    walletId = "wal_1";
    expect(toDeposit(deposit(sig(1), "3.2"), { walletId })).toEqual([
      expect.objectContaining({ instructionIndex: 3, innerInstructionIndex: 2, amount: "5" }),
    ]);
    expect(toDeposit(deposit(sig(1), "4"), { walletId })[0]?.innerInstructionIndex).toBeNull();
  });

  it("leaves out sends, failed transfers and other wallets", () => {
    walletId = "wal_1";
    const base = deposit(sig(1), "0");
    expect(
      toDeposit({ ...base, row: { ...base.row, direction: "outbound" } }, { walletId })
    ).toEqual([]);
    expect(toDeposit({ ...base, row: { ...base.row, status: "failed" } }, { walletId })).toEqual(
      []
    );
    expect(toDeposit(base, { walletId: "wal_other" })).toEqual([]);
  });
});

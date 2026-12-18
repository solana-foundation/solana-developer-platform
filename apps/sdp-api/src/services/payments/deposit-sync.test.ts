/**
 * The deposit sync against Postgres (ADR 0015), with the chain mocked: what it records, what it
 * leaves to SDP operations, how a scan resumes, and that a lost lease commits nothing.
 */

import * as solanaRpc from "@sdp/rpc/solana";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { getBase58Decoder } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { createPostgresUnifiedTransactionsRepository } from "@/db/repositories/unified-transactions.repository.postgres";
import {
  DEPOSIT_INSERT_BATCH,
  type WalletScan,
  walletScanSchema,
} from "@/db/repositories/wallet-deposit-syncs.repository.postgres";
import {
  DEPOSIT_SYNC_WANTED_CHANNEL,
  depositSyncWantedSchema,
  listenOnWalletChannel,
} from "@/db/wallet-watch-notifications";
import type { ObservedMovement } from "@/routes/payments/transfers/observed-transfers";
import * as observedTransfers from "@/routes/payments/transfers/observed-transfers";
import { MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS } from "@/routes/payments/transfers/observed-transfers";
import { inSandboxScope, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { createFakeChain, installFakeChain, observedRow } from "@/test/helpers/deposit-sync-chain";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import {
  createDepositSyncsRepository,
  DEPOSIT_SYNC_LIMITS,
  dropSettledClosedAccounts,
  nextAddressScan,
  requestDepositSync,
  roundRead,
  syncClaimedWallet,
  tokenAccountsToScan,
  toMovement,
  withSendsBackfill,
} from "./deposit-sync";

const chain = createFakeChain("no-body");

const ORG = "org_deposit_sync";
const PROJECT = `prj_${ORG}`;
const USER = "usr_deposit_sync";
const WALLET_ADDRESS = "AMX5b8Rwt5yZd3Zdyfa7QcL6BYvLPS1uUqZGVRbe6DoC";
const SENDER = "C8gNHiN7huZr5g6foxuPZqPh2kbQHiGQUDkhcnL7CFzk";
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

/** A token account address, distinct per `n`. */
function account(n: number): string {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  bytes[31] = 9;
  return getBase58Decoder().decode(bytes);
}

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

/** A movement out of the wallet to `to`: its address, or its associated token account unless `toWalletAddress` is false. */
function send(
  signature: string,
  position: string,
  to: string,
  amount = "5",
  toWalletAddress = true,
  receivedAmount?: string
): ObservedMovement {
  return {
    position,
    toWalletAddress,
    receivedAmount,
    row: observedRow({
      walletId,
      signature,
      sourceAddress: WALLET_ADDRESS,
      destinationAddress: to,
      token: USDC,
      amount,
      direction: "outbound",
    }),
  };
}

const OTHER_ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

/** Another active wallet of the project. */
async function seedOtherWallet(): Promise<{ id: string; walletId: string }> {
  const { wallet } = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    seedManagedCustodyWallet(getDb(env), {
      organizationId: ORG,
      projectId: PROJECT,
      provider: "local",
      publicKey: OTHER_ADDRESS,
    })
  );
  return { id: wallet.id, walletId: wallet.walletId };
}

/** The wallet's recorded movements, in or out, with the kind the ledger lists them as. */
async function recordedMovements(wallet: string = custodyWalletId) {
  return runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    getDb(env).queryMany(
      `SELECT pt.direction, u.ledger_kind AS kind, pt.amount, pt.source_address FROM payment_transfers pt
         JOIN unified_transactions u ON u.module = 'payments' AND u.module_id = pt.id
        WHERE pt.custody_wallet_id = ? AND pt.observed_at IS NOT NULL
        ORDER BY pt.instruction_index, pt.inner_instruction_index`,
      [wallet]
    )
  );
}

function setHistory(signatures: string[]): void {
  chain.history.set(
    WALLET_ADDRESS,
    signatures.map((signature, index) => ({ signature, err: null, slot: BigInt(1000 - index) }))
  );
}

async function syncOnce(woken: string = custodyWalletId): Promise<void> {
  const repo = createDepositSyncsRepository(env);
  const claim = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    repo.claimWallet({
      environment: "sandbox",
      custodyWalletId: woken,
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
      "UPDATE wallet_deposit_syncs SET retry_at = now() WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
      [custodyWalletId]
    )
  );
}

/** Drop `keys` from each address's saved scan state, as a revision that does not know them writes it. */
async function stripScanKeys(keys: string[]): Promise<void> {
  await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
    getDb(env).execute(
      `UPDATE wallet_deposit_syncs
          SET scan = (SELECT jsonb_object_agg(e.key, e.value - ?::text[]) FROM jsonb_each(scan) e)
        WHERE address = ?`,
      [keys, WALLET_ADDRESS]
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
         FROM wallet_deposit_syncs WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)`,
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
  chain.tokenAccountMints.clear();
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
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0"), deposit(tx, "1"), deposit(tx, "2.0", "1")]);

    await syncOnce();
    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["5", "5", "1"]);
  });

  it("records a send to an address outside the project as an external send", async () => {
    const tx = sig(2);
    setHistory([tx]);
    chain.movements.set(tx, [send(tx, "0", SENDER, "3")]);

    await syncOnce();
    await syncOnce();

    expect(await recordedMovements()).toEqual([
      { direction: "outbound", kind: "external_send", amount: "3", source_address: WALLET_ADDRESS },
    ]);
  });

  // A revision before sends were recorded read past them, and wrote scan states without `sends`:
  // this revision reads below each such checkpoint again, keeps the checkpoint, and reads what
  // arrived since as usual.
  it("backfills the sends an earlier revision read past, below its checkpoint, once", async () => {
    const tx = sig(5);
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0", "4")]);
    await syncOnce();
    await stripScanKeys(["sends"]);
    // What the earlier revision dropped, and what arrived since its checkpoint.
    chain.movements.set(tx, [deposit(tx, "0", "4"), send(tx, "1", SENDER, "1")]);
    const newer = sig(6);
    setHistory([newer, tx]);
    chain.movements.set(newer, [deposit(newer, "0", "6")]);

    await syncOnce();
    const reads = chain.bodyReads;
    await syncOnce();

    expect(await recordedMovements()).toEqual([
      { direction: "inbound", kind: "deposit", amount: "4", source_address: SENDER },
      { direction: "inbound", kind: "deposit", amount: "6", source_address: SENDER },
      { direction: "outbound", kind: "external_send", amount: "1", source_address: WALLET_ADDRESS },
    ]);
    // Once: the next sync reads nothing it already read.
    expect(chain.bodyReads).toBe(reads);
  });

  // A previous revision that takes a backfill over (a rollback mid-rollout) drops its `floor`
  // and `sends`, and finishes what is left as its own interval: down to the old checkpoint,
  // every deposit included. The next sync of this revision backfills again.
  it("loses no deposit when a previous revision takes a backfill over", async () => {
    const checkpoint = sig(9_000);
    setHistory([checkpoint]);
    chain.movements.set(checkpoint, []);
    await syncOnce();
    await stripScanKeys(["sends"]);
    const count = 450;
    const fresh = Array.from({ length: count }, (_, index) => sig(index + 10));
    setHistory([...fresh, checkpoint]);
    for (const signature of fresh) chain.movements.set(signature, [deposit(signature, "0")]);

    await syncOnce();
    expect((await syncRow())?.status).toBe("reading");
    // The previous revision's read: the same interval, without what it does not know.
    await stripScanKeys(["sends", "floor"]);
    await afterResumeDelay();
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(count);
    expect((await syncRow())?.status).toBe("read");

    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(count);
    expect((await syncRow())?.status).toBe("read");
  });

  it("records a send into another wallet's other token account itself, as an internal transfer", async () => {
    await seedOtherWallet();
    const tx = sig(7);
    setHistory([tx]);
    // Not the receiving wallet's associated token account: its own sync would not record it.
    chain.movements.set(tx, [send(tx, "0", OTHER_ADDRESS, "2", false)]);

    await syncOnce();

    expect(await recordedMovements()).toEqual([
      {
        direction: "outbound",
        kind: "internal_transfer",
        amount: "2",
        source_address: WALLET_ADDRESS,
      },
    ]);
  });

  // The sending wallet writes the receiver's row, at what it can spend: no wait on a read of the
  // receiving wallet, which may never come or never reach the move. That read finds it recorded.
  it("records a move between two of the project's wallets once, as the receiver's row", async () => {
    const other = await seedOtherWallet();
    const tx = sig(3);
    setHistory([tx]);
    // The move out, with a fee the mint withheld, and a move to the wallet itself.
    chain.movements.set(tx, [
      send(tx, "0", OTHER_ADDRESS, "2", true, "1.9"),
      send(tx, "1", WALLET_ADDRESS),
    ]);
    await syncOnce();
    const recorded = [
      {
        direction: "inbound",
        kind: "internal_transfer",
        amount: "1.9",
        source_address: WALLET_ADDRESS,
      },
    ];
    expect(await recordedMovements()).toEqual([]);
    expect(await recordedMovements(other.id)).toEqual(recorded);

    chain.history.set(OTHER_ADDRESS, [{ signature: tx, err: null, slot: 1000n }]);
    chain.movements.set(tx, [
      {
        position: "0",
        row: observedRow({
          walletId: other.walletId,
          signature: tx,
          sourceAddress: WALLET_ADDRESS,
          destinationAddress: OTHER_ADDRESS,
          token: USDC,
          amount: "1.9",
          direction: "inbound",
        }),
      },
    ]);
    await syncOnce(other.id);

    expect(await recordedMovements(other.id)).toEqual(recorded);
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
    // Owned before its body is read: an SDP send costs no transaction read.
    expect(chain.bodyReads).toBe(0);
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
        "UPDATE wallet_deposit_syncs SET synced_at = NULL WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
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
        "SELECT scan FROM wallet_deposit_syncs WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      )
    );
    expect(state?.scan[WALLET_ADDRESS]).toMatchObject({
      stage: "reading",
      until: old,
      upper: fresh[0],
    });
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
    expect(row).toMatchObject({ status: "unread", failures: 0, scan: {}, synced_at: null });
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
          "UPDATE wallet_deposit_syncs SET status = 'read', synced_at = now() - interval '90 seconds' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
          [custodyWalletId]
        )
      );
      expect((await ask()).status).toBe("current");
      await vi.waitFor(() => expect(received).toHaveLength(2));

      // Synced just now: nothing to wake.
      await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        getDb(env).execute(
          "UPDATE wallet_deposit_syncs SET synced_at = now() WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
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

  it("marks a large project's wallets in turn, a backing-off wallet included", async () => {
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
          "SELECT (SELECT cw.id FROM custody_wallets cw WHERE cw.organization_id = s.organization_id AND cw.project_id = s.project_id AND cw.public_key = s.address ORDER BY cw.id LIMIT 1) AS custody_wallet_id FROM wallet_deposit_syncs s WHERE project_id = ? ORDER BY wanted_at DESC",
          [PROJECT]
        )
      );
    await mark();
    const first = (await wanted())[0]?.custody_wallet_id;
    // The first wallet backs off and never finishes a sync: the next read still marks the other.
    await system(() =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET retry_at = now() + interval '10 minutes', wanted_at = now() - interval '2 minutes' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [first]
      )
    );
    await mark();
    expect((await wanted()).map((row) => row.custody_wallet_id).sort()).toEqual(
      [custodyWalletId, second.id].sort()
    );
  });

  // A read marks at most `maxWallets`, but answers for every wallet: one outside the batch
  // still part way through a read keeps the answer updating.
  it("judges freshness over every wallet, not only those it marks", async () => {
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
    await mark();
    await mark();
    // Both synced; the one synced last, which sorts out of a batch of one, is mid read again.
    await system(() =>
      getDb(env).execute(
        `UPDATE wallet_deposit_syncs
            SET synced_at = now() - CASE WHEN address = (SELECT public_key FROM custody_wallets WHERE id = ?) THEN interval '0 s'
                                         ELSE interval '5 s' END,
                status = CASE WHEN address = (SELECT public_key FROM custody_wallets WHERE id = ?) THEN 'reading' ELSE 'read' END
          WHERE project_id = ?`,
        [second.id, second.id, PROJECT]
      )
    );

    expect(await mark()).toMatchObject({ status: "updating" });
  });

  // Every dashboard read marks its project's wallets: one marked within the minute is not
  // written again, and still reads as it stands.
  it("leaves a wallet wanted within the minute unwritten, and still judges it", async () => {
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const mark = () =>
      system(() =>
        repo.markWanted({
          organizationId: ORG,
          projectId: PROJECT,
          custodyWalletId: undefined,
          staleBeforeMs: 60_000,
          currentWithinMs: 120_000,
          maxWallets: 10,
        })
      );
    const rowVersion = async () =>
      (
        await system(() =>
          getDb(env).queryOne<{ xmin: string }>(
            "SELECT xmin::text FROM wallet_deposit_syncs WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
            [custodyWalletId]
          )
        )
      )?.xmin;

    expect(await mark()).toMatchObject({ status: "updating" });
    const firstVersion = await rowVersion();
    expect(await mark()).toMatchObject({ status: "updating" });
    expect(await rowVersion()).toBe(firstVersion);

    await system(() =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET wanted_at = now() - interval '2 minutes' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      )
    );
    const agedVersion = await rowVersion();
    await mark();
    expect(await rowVersion()).not.toBe(agedVersion);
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
          WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)`,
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

describe("deposit sync coverage", () => {
  installClusterRpcStub();

  // Two connections to one key are two custody wallets at one address.
  it("records a movement once for twin wallets at one address, and lists it under either", async () => {
    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
        publicKey: WALLET_ADDRESS,
      })
    );
    setHistory([sig(1)]);
    // The movement names whichever twin reads the address: the reader maps it to its wallet.
    vi.mocked(observedTransfers.readObservedMovements).mockImplementation(async (_, context) => {
      const reader = context.walletIdsByAddress.get(WALLET_ADDRESS);
      if (reader === undefined) throw new Error("the address is not mapped");
      const movement = deposit(sig(1), "0");
      return [{ ...movement, row: { ...movement.row, wallet_id: reader } }];
    });

    await syncOnce(custodyWalletId);
    await syncOnce(twin.wallet.id);
    const state = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      requestDepositSync(createDepositSyncsRepository(env), {
        organizationId: ORG,
        projectId: PROJECT,
        custodyWalletId: twin.wallet.id,
      })
    );

    const recorded = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryMany(
        "SELECT id FROM payment_transfers WHERE organization_id = ? AND observed_at IS NOT NULL",
        [ORG]
      )
    );
    expect(recorded).toHaveLength(1);
    // One wallet syncs the address for both, whichever one a wake or a read names.
    const rows = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryMany<{ custody_wallet_id: string }>(
        "SELECT (SELECT cw.id FROM custody_wallets cw WHERE cw.organization_id = s.organization_id AND cw.project_id = s.project_id AND cw.public_key = s.address ORDER BY cw.id LIMIT 1) AS custody_wallet_id FROM wallet_deposit_syncs s WHERE organization_id = ?",
        [ORG]
      )
    );
    expect(rows).toHaveLength(1);
    expect(state.status).toBe("current");
    for (const wallet of [custodyWalletId, twin.wallet.id]) {
      const listed = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        createPostgresUnifiedTransactionsRepository(getDb(env)).list({
          organizationId: ORG,
          projectId: PROJECT,
          modules: ["payments"],
          paymentKinds: ["deposit"],
          excludedRampProviders: [],
          custodyWalletId: wallet,
          limit: 10,
        })
      );
      expect(listed.rows.map((row) => row.signature)).toEqual([sig(1)]);
    }
  });

  // The owner and its token accounts share one sync's budget: a wallet whose own history keeps
  // filling it still reads its token accounts every pass.
  it("reads a token account's deposit while the owner's history fills every pass", async () => {
    // The owner's transactions are empty, so every one of its bodies is read and charged.
    chain.unlisted = "empty";
    try {
      const ata = account(51);
      chain.tokenAccounts = [ata];
      const busy = (pass: number) =>
        Array.from({ length: DEPOSIT_SYNC_LIMITS.bodiesPerSync }, (_, n) =>
          sig(5_000 + pass * 1_000 + n)
        );
      setHistory(busy(0));
      chain.history.set(ata, [{ signature: sig(52), err: null, slot: 2000n }]);
      chain.movements.set(sig(52), [deposit(sig(52), "0", "9")]);

      await syncOnce();
      expect((await recordedDeposits()).map((d) => d.amount)).toEqual(["9"]);

      // Each later pass brings a full budget of new owner history, and a new token-account
      // deposit that the same pass records.
      const received = ["9"];
      for (const pass of [1, 2, 3]) {
        const latest = sig(60 + pass);
        chain.history.set(ata, [
          { signature: latest, err: null, slot: BigInt(2000 + pass) },
          ...(chain.history.get(ata) ?? []),
        ]);
        chain.movements.set(latest, [deposit(latest, "0", String(pass))]);
        received.push(String(pass));
        // The owner keeps all its history; each pass adds a budget's worth on top.
        setHistory(Array.from({ length: pass + 1 }, (_, n) => busy(pass - n)).flat());
        await afterResumeDelay();
        await syncOnce();
        expect((await recordedDeposits()).map((d) => d.amount).sort()).toEqual(
          [...received].sort()
        );
      }
    } finally {
      chain.unlisted = "no-body";
    }
  });

  /** The saved scan, parsed as a claim parses it; a missing sync row fails the test. */
  async function savedScan(): Promise<WalletScan> {
    const row = await syncRow();
    if (row === null) throw new Error("no deposit sync row for the wallet");
    return walletScanSchema.parse(row.scan);
  }

  /** The saved scan's addresses read through, by address. */
  async function readThrough(): Promise<Record<string, unknown>> {
    const { walletScanSchema } = await import(
      "@/db/repositories/wallet-deposit-syncs.repository.postgres"
    );
    const scan = walletScanSchema.parse((await syncRow())?.scan);
    return Object.fromEntries(
      Object.entries(scan).filter(([, state]) => state.stage === "current")
    );
  }

  it("reads every token account, a sync at a time, before reading as current", async () => {
    chain.tokenAccounts = Array.from({ length: MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS + 2 }, (_, n) =>
      account(n)
    );
    chain.unlisted = "empty";
    try {
      await syncOnce();
      // Every account is saved when found; one sync reads through as many as it may.
      expect(Object.keys(await savedScan())).toHaveLength(chain.tokenAccounts.length + 1);
      expect(Object.values(await readThrough())).toHaveLength(
        MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS + 1
      );
      expect((await syncRow())?.status).toBe("unread");

      await afterResumeDelay();
      await syncOnce();
      expect(Object.values(await readThrough())).toHaveLength(chain.tokenAccounts.length + 1);
      expect((await syncRow())?.status).toBe("read");
    } finally {
      chain.unlisted = "no-body";
    }
  });

  // An interval resumed after a gap ends at the head it saw then: what arrived since is read too
  // before the wallet reads as current.
  it("reads signatures that arrived while a gap held an interval open", async () => {
    const [a, b, c] = [sig(1), sig(2), sig(3)];
    setHistory([b, a]);
    chain.movements.set(b, [deposit(b, "0", "2")]);
    await syncOnce();
    expect((await syncRow())?.status).toBe("unread");

    chain.movements.set(a, [deposit(a, "0", "1")]);
    chain.movements.set(c, [deposit(c, "0", "3")]);
    setHistory([c, b, a]);
    await afterResumeDelay();
    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount).sort()).toEqual(["1", "2", "3"]);
    expect((await syncRow())?.status).toBe("read");
  });

  it("does not claim current after checking just 24 stale accounts", async () => {
    chain.tokenAccounts = Array.from({ length: 25 }, (_, i) => account(i)).sort((a, b) =>
      a.localeCompare(b)
    );
    await syncOnce();
    await afterResumeDelay();
    await syncOnce();
    const saved = await syncRow();
    const { walletScanSchema } = await import(
      "@/db/repositories/wallet-deposit-syncs.repository.postgres"
    );
    const scan = walletScanSchema.parse(saved?.scan);
    // One instant for both, from one clock: the accounts were last read in the round that
    // finished an hour ago.
    const hourAgo = new Date(Date.now() - 3600000).toISOString();
    for (const state of Object.values(scan)) if (state.stage !== "found") state.checkedAt = hourAgo;
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET scan=?::jsonb, synced_at=?::timestamptz WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [JSON.stringify(scan), hourAgo, custodyWalletId]
      )
    );
    chain.history.set(chain.tokenAccounts[24], [{ signature: sig(123), err: null, slot: 2000n }]);
    chain.movements.set(sig(123), [deposit(sig(123), "0", "8")]);
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(0);
    const state = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      requestDepositSync(createDepositSyncsRepository(env), {
        organizationId: ORG,
        projectId: PROJECT,
        custodyWalletId,
      })
    );
    expect(state.status).toBe("updating");
  });
  it("does not claim current after checking just 24 stale accounts inherited from a twin", async () => {
    chain.tokenAccounts = Array.from({ length: 25 }, (_, i) => account(i)).sort((a, b) =>
      a.localeCompare(b)
    );
    await syncOnce();
    await afterResumeDelay();
    await syncOnce();
    const saved = await syncRow();
    const { walletScanSchema } = await import(
      "@/db/repositories/wallet-deposit-syncs.repository.postgres"
    );
    const scan = walletScanSchema.parse(saved?.scan);
    // One instant for both, from one clock: the accounts were last read in the round that
    // finished an hour ago.
    const hourAgo = new Date(Date.now() - 3600000).toISOString();
    for (const state of Object.values(scan)) if (state.stage !== "found") state.checkedAt = hourAgo;
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET scan=?::jsonb, synced_at=?::timestamptz WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [JSON.stringify(scan), hourAgo, custodyWalletId]
      )
    );
    chain.history.set(chain.tokenAccounts[24], [{ signature: sig(123), err: null, slot: 2000n }]);
    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const seeded = await seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
        publicKey: WALLET_ADDRESS,
      });
      await getDb(env).execute("UPDATE custody_wallets SET status = 'archived' WHERE id = ?", [
        custodyWalletId,
      ]);
      return seeded;
    });
    walletId = twin.wallet.walletId;
    chain.movements.set(sig(123), [deposit(sig(123), "0", "8")]);
    await syncOnce(twin.wallet.id);
    const count = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryOne<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM payment_transfers WHERE project_id=? AND signature=? AND observed_at IS NOT NULL",
        [PROJECT, sig(123)]
      )
    );
    expect(count?.n).toBe(0);
    const state = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      requestDepositSync(createDepositSyncsRepository(env), {
        organizationId: ORG,
        projectId: PROJECT,
        custodyWalletId: twin.wallet.id,
      })
    );
    expect(state.status).toBe("updating");
  });
  // The first sync's cap is for the wallet's first read only: an account opened since has a short
  // history, and capping it would skip deposits nothing else records.
  it("reads a token account found after the first sync all the way back", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");

    const history = Array.from({ length: 250 }, (_, n) => ({
      signature: sig(2_000 + n),
      err: null,
      slot: BigInt(5_000 - n),
    }));
    chain.tokenAccounts = [account(5)];
    chain.history.set(account(5), history);
    const oldest = sig(2_249);
    chain.movements.set(oldest, [deposit(oldest, "0", "7")]);
    chain.unlisted = "empty";
    try {
      await syncOnce();
    } finally {
      chain.unlisted = "no-body";
    }

    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["7"]);
    expect((await syncRow())?.status).toBe("read");
  });

  // The first sync can take several passes to rotate through every account: an account first
  // reached on a later pass of it keeps the first sync's cap.
  it("keeps the first sync's cap for accounts reached on its later passes", async () => {
    chain.tokenAccounts = Array.from({ length: MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS + 1 }, (_, n) =>
      account(n)
    );
    chain.unlisted = "empty";
    try {
      await syncOnce();
      const read = await readThrough();
      const skipped = chain.tokenAccounts.filter((tokenAccount) => !(tokenAccount in read));
      expect(skipped).toHaveLength(1);
      chain.history.set(
        skipped[0],
        Array.from({ length: 250 }, (_, n) => ({
          signature: sig(3_000 + n),
          err: null,
          slot: BigInt(6_000 - n),
        }))
      );
      const oldest = sig(3_249);
      chain.movements.set(oldest, [deposit(oldest, "0", "9")]);
      await afterResumeDelay();
      await syncOnce();
    } finally {
      chain.unlisted = "no-body";
    }

    expect(await recordedDeposits()).toEqual([]);
    expect((await syncRow())?.status).toBe("read");
  });

  it("reads no token account in a mint it would not record", async () => {
    const junk = Array.from({ length: MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS + 6 }, (_, n) =>
      account(100 + n)
    );
    for (const [n, tokenAccount] of junk.entries()) {
      chain.tokenAccountMints.set(tokenAccount, account(900 + n));
    }
    chain.tokenAccounts = [...junk, account(1)];
    chain.history.set(account(1), [{ signature: sig(5), err: null, slot: 1000n }]);
    chain.movements.set(sig(5), [deposit(sig(5), "0", "3")]);

    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["3"]);
    expect(chain.signatureCalls).toBe(2);
    expect(Object.keys(await savedScan()).sort()).toEqual([WALLET_ADDRESS, account(1)].sort());
    expect((await syncRow())?.status).toBe("read");
  });

  // A twin that takes over an address another twin synced picks up where that one stood.
  it("starts a twin's new sync row from the scan its twin left", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    await syncOnce();
    const row = await syncRow();
    const left = row?.scan;
    const syncedAt = row?.synced_at;
    expect(syncedAt).not.toBeNull();

    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const seeded = await seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
        publicKey: WALLET_ADDRESS,
      });
      await getDb(env).execute("UPDATE custody_wallets SET status = 'archived' WHERE id = ?", [
        custodyWalletId,
      ]);
      return seeded;
    });
    const repo = createDepositSyncsRepository(env);
    const claim = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId: twin.wallet.id,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );

    expect(claim?.custodyWalletId).toBe(twin.wallet.id);
    expect(claim?.scan).toEqual(left);
    // The address finished its first full read, so an account opened since reads in full.
    expect(claim?.syncedAt?.toISOString()).toBe(new Date(syncedAt ?? "").toISOString());
  });

  it("captures a deposit into a previously current ATA closed between scans", async () => {
    chain.tokenAccounts = [account(0)];
    chain.history.set(account(0), [{ signature: sig(10), err: null, slot: 999n }]);
    chain.movements.set(sig(10), []);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    chain.tokenAccounts = [];
    chain.history.set(account(0), [
      { signature: sig(12), err: null, slot: 1001n },
      { signature: sig(11), err: null, slot: 1000n },
      { signature: sig(10), err: null, slot: 999n },
    ]);
    setHistory([sig(12)]);
    chain.movements.set(sig(12), []);
    chain.movements.set(sig(11), [deposit(sig(11), "0", "4")]);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    expect((await recordedDeposits()).map((d) => d.amount)).toEqual(["4"]);
  });
  // A token account emptied and closed part way through a read still holds deposits its owner's
  // history may not name: it is read to the end before the wallet reads as current.
  it("finishes reading a token account closed part way through its read", async () => {
    const [a, b] = [sig(21), sig(22)];
    chain.tokenAccounts = [account(0)];
    chain.history.set(account(0), [
      { signature: b, err: null, slot: 1000n },
      { signature: a, err: null, slot: 999n },
    ]);
    chain.movements.set(b, [deposit(b, "0", "2")]);
    await syncOnce();
    expect((await syncRow())?.status).toBe("unread");

    chain.tokenAccounts = [];
    chain.movements.set(a, [deposit(a, "0", "1")]);
    await afterResumeDelay();
    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount).sort()).toEqual(["1", "2"]);
    expect((await syncRow())?.status).toBe("read");
  });

  it("charges every body read it dispatched against the budget, found or not", async () => {
    // Each token account's newest body is missing: none of the reads takes a transaction.
    chain.tokenAccounts = [account(1), account(2), account(3), account(4)];
    for (const [index, tokenAccount] of chain.tokenAccounts.entries()) {
      chain.history.set(
        tokenAccount,
        Array.from({ length: DEPOSIT_SYNC_LIMITS.pageSize }, (_, n) => ({
          signature: sig(index * 1_000 + n),
          err: null,
          slot: BigInt(5_000 - n),
        }))
      );
    }

    await syncOnce();

    expect(chain.bodyReads).toBeLessThanOrEqual(DEPOSIT_SYNC_LIMITS.bodiesPerSync);
  });

  it("matches SOL transfers against the wallet's own address, never its token accounts", async () => {
    chain.tokenAccounts = [account(1)];
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    vi.mocked(observedTransfers.readObservedMovements).mockClear();

    await syncOnce();

    const contexts = vi
      .mocked(observedTransfers.readObservedMovements)
      .mock.calls.map(([, context]) => [...context.walletIdsByAddress.keys()]);
    expect(contexts).toEqual([[WALLET_ADDRESS]]);
  });

  it("keeps a chain change that stopped part way due without a reader", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");

    // The next chain change fails its read: nobody wants the wallet, but its new history is
    // still unread, so the minute cron claims it once its retry is due.
    vi.mocked(solanaRpc.getSignaturesForAddress).mockRejectedValueOnce(new Error("rpc down"));
    await syncOnce();
    expect((await syncRow())?.status).toBe("reading");
    await afterResumeDelay();

    const claimed = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      createDepositSyncsRepository(env).claimDue({
        environment: "sandbox",
        wantedSinceMs: DEPOSIT_SYNC_LIMITS.wantedForMs,
        staleBeforeMs: DEPOSIT_SYNC_LIMITS.staleAfterMs,
        leaseMs: 60_000,
        limit: 500,
      })
    );
    expect(claimed.map((claim) => claim.custodyWalletId)).toContain(custodyWalletId);
  });

  it("does not take a catalogue address on a cluster where it holds another mint", async () => {
    // The mainnet USDS address holds an unrelated mint on devnet.
    const usds = WELL_KNOWN_TOKENS.USDS.mints["mainnet-beta"].address;
    setHistory([sig(1)]);
    chain.movements.set(sig(1), [deposit(sig(1), "0", "7", usds), deposit(sig(1), "1", "8")]);

    await syncOnce();

    expect((await recordedDeposits()).map((row) => row.amount)).toEqual(["8"]);
  });

  // A provider-settled Earn withdrawal pays the wallet in the provider's own transaction, which
  // the ledger lists under the withdrawal: it is not a second, Payments deposit.
  it("leaves an Earn provider's verified delivery to its withdrawal", async () => {
    const delivered = sig(40);
    const recordedEarlier = sig(41);
    setHistory([recordedEarlier]);
    chain.movements.set(recordedEarlier, [deposit(recordedEarlier, "0")]);
    await syncOnce();
    expect(await recordedDeposits()).toHaveLength(1);
    await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const db = getDb(env);
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind,
           custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
         VALUES ('pos_deposit_sync', ?, ?, 'sandbox', 'wisdomtree', 'vault_direct', ?, ?, ?, ?,
           'Earn', sdp_iso_now())
         ON CONFLICT (id) DO NOTHING`,
        [ORG, PROJECT, custodyWalletId, SENDER, sig(50).slice(0, 44), USDC]
      );
      for (const [id, destination] of [
        ["em_delivered", delivered],
        ["em_recorded_earlier", recordedEarlier],
      ]) {
        await db.execute(
          `INSERT INTO earn_movements (id, organization_id, project_id, environment, provider,
             execution_model, direction, position_id, status, denomination, amount_requested,
             custody_wallet_id, vault_address, signature, signed_transaction,
             last_valid_block_height, request_id, idempotency_fingerprint, destination_address,
             confirmed_at, settled_at, provider_data)
           VALUES (?, ?, ?, 'sandbox', 'wisdomtree', 'vault_direct', 'withdrawal',
             'pos_deposit_sync', 'finalized', ?, '5', ?, ?, ?, 'signed', 1, ?, ?, ?,
             sdp_iso_now(), sdp_iso_now(), ?::jsonb)`,
          [
            id,
            ORG,
            PROJECT,
            USDC,
            custodyWalletId,
            SENDER,
            `${id}_source`,
            id,
            id,
            WALLET_ADDRESS,
            JSON.stringify({
              providerSettlement: {
                outcome: "delivered",
                sourceSignature: `${id}_source`,
                destinationSignature: destination,
                ownerAddress: WALLET_ADDRESS,
                providerReference: SENDER,
                tokenMint: USDC,
                amount: "5",
                observedSlot: "42",
              },
            }),
          ]
        );
      }
      await db.execute(
        "UPDATE wallet_deposit_syncs SET synced_at = NULL WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      );
    });
    setHistory([delivered, recordedEarlier]);
    chain.movements.set(delivered, [deposit(delivered, "0")]);

    try {
      await syncOnce();

      // Neither the new delivery nor the one recorded before its settlement was verified.
      expect(await recordedDeposits()).toEqual([]);
    } finally {
      await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
        await getDb(env).execute("DELETE FROM earn_movements WHERE organization_id = ?", [ORG]);
        await getDb(env).execute("DELETE FROM earn_positions WHERE organization_id = ?", [ORG]);
      });
    }
  });

  it("cleans up a claimed deposit after an idle twin handoff", async () => {
    const tx = sig(5);
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0")]);
    await syncOnce();
    // Recorded a month ago, at the wallet's last sync; the operation records its signature since.
    await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const db = getDb(env);
      await db.execute(
        "UPDATE payment_transfers SET observed_at = now() - interval '30 days' WHERE custody_wallet_id = ? AND observed_at IS NOT NULL",
        [custodyWalletId]
      );
      await db.execute(
        "UPDATE wallet_deposit_syncs SET synced_at = now() - interval '30 days' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      );
      await db.execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           created_at, updated_at)
         VALUES ('xfr_quiet_op', ?, ?, ?, ?, ?, ?, ?, '5', 'onramp', 'inbound', 'completed', ?,
           sdp_iso_now(), sdp_iso_now())`,
        [ORG, PROJECT, custodyWalletId, walletId, SENDER, WALLET_ADDRESS, USDC, tx]
      );
    });

    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const seeded = await seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
        publicKey: WALLET_ADDRESS,
      });
      await getDb(env).execute("UPDATE custody_wallets SET status = 'archived' WHERE id = ?", [
        custodyWalletId,
      ]);
      return seeded;
    });
    await syncOnce(twin.wallet.id);
    expect(await recordedDeposits()).toEqual([]);
  });

  it.each(["returning", "new", "same"] as const)(
    "resumes the last discovered account with a %s reader after handoff",
    async (reader) => {
      await syncOnce();
      const originalWalletId = walletId;
      const connect = (id: string) =>
        runWithSystemDatabaseIdentity("test:deposit-sync", () =>
          seedManagedCustodyWallet(getDb(env), {
            organizationId: ORG,
            projectId: PROJECT,
            id,
            provider: "local",
            publicKey: WALLET_ADDRESS,
          })
        );
      const deactivate = (id: string) =>
        runWithSystemDatabaseIdentity("test:deposit-sync", () =>
          getDb(env).execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [id])
        );
      // The lowest active wallet id reads the address. For a new third connection,
      // make the first two readers sort in chronological order.
      if (reader === "new") await deactivate(custodyWalletId);
      const second = await connect(
        reader === "new"
          ? "cwlt_ffffffff-ffff-4fff-bfff-ffffffffffff"
          : "cwlt_00000000-0000-4000-8000-000000000000"
      );
      const ata = account(21);
      walletId = second.wallet.walletId;
      chain.tokenAccounts = [ata];
      chain.history.set(ata, [{ signature: sig(11), err: null, slot: 1000n }]);
      chain.missingOnce.add(sig(11));
      chain.movements.set(sig(11), [deposit(sig(11), "0", "4")]);
      await syncOnce(second.wallet.id);
      const pending = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        getDb(env).queryOne<{ status: string; scan: object }>(
          "SELECT status, scan FROM wallet_deposit_syncs WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
          [second.wallet.id]
        )
      );
      expect(pending?.status).toBe("reading");
      expect(pending?.scan).toHaveProperty(ata);
      // Only the close is in the owner's signature history. The deposit body is now available.
      chain.tokenAccounts = [];
      chain.history.set(ata, [
        { signature: sig(12), err: null, slot: 1001n },
        { signature: sig(11), err: null, slot: 1000n },
      ]);
      chain.history.set(WALLET_ADDRESS, [{ signature: sig(12), err: null, slot: 1001n }]);
      chain.movements.set(sig(12), []);
      let active = custodyWalletId;
      // The address's one row waits out the part-read sync's resume delay, whoever reads next.
      await afterResumeDelay();
      if (reader === "same") {
        active = second.wallet.id;
      } else {
        await deactivate(second.wallet.id);
        walletId = originalWalletId;
        if (reader === "new") {
          const third = await connect("cwlt_44444444-4444-4444-8444-444444444444");
          active = third.wallet.id;
          walletId = third.wallet.walletId;
        }
      }
      chain.movements.set(sig(11), [deposit(sig(11), "0", "4")]);
      await syncOnce(active);
      const state = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        requestDepositSync(createDepositSyncsRepository(env), {
          organizationId: ORG,
          projectId: PROJECT,
          custodyWalletId: active,
        })
      );
      expect(state.status).toBe("current");
      const payments = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
        getDb(env).queryMany<{ amount: string }>(
          "SELECT amount FROM payment_transfers WHERE project_id=? AND signature=? AND observed_at IS NOT NULL",
          [PROJECT, sig(11)]
        )
      );
      expect(payments).toEqual([{ amount: "4" }]);
    }
  );

  // Workers for two wallets at one address never overlap: the address has one lease.
  it("refuses a twin's claim while another worker holds the address", async () => {
    await syncOnce();
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const held = await system(() =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    expect(held).not.toBeNull();
    const twin = await system(() =>
      seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        id: "cwlt_00000000-0000-4000-8000-000000000000",
        provider: "local",
        publicKey: WALLET_ADDRESS,
      })
    );

    const refused = await system(() =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId: twin.wallet.id,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    expect(refused).toBeNull();
  });

  // One statement binds at most 65,535 parameters, so a page with more movements than one insert
  // takes is written in batches inside its transaction.
  it("records a page with more movements than one insert takes", async () => {
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const claim = await system(() =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    if (claim === null) throw new Error("wallet not claimed");
    const count = DEPOSIT_INSERT_BATCH * 2 + 5;
    const deposits = Array.from({ length: count }, (_, index) => ({
      id: `xfr_batch_${index}`,
      direction: "inbound" as const,
      signature: sig(61),
      instructionIndex: index,
      innerInstructionIndex: null,
      sourceAddress: SENDER,
      destinationAddress: WALLET_ADDRESS,
      token: USDC,
      amount: "1",
      slot: 1000,
      fee: 0,
      occurredAt: new Date().toISOString(),
    }));

    expect(await system(() => repo.commitPage({ claim, deposits, scan: {} }))).toBe(true);
    expect(await recordedDeposits()).toHaveLength(count);
  });

  // A chain change that finds the address held is noted, not dropped: the holder may have read
  // before the change was finalized, so the next claim reads the address again.
  it("reads an address again when the chain changed while another worker held it", async () => {
    await syncOnce();
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const held = await system(() =>
      repo.claimWallet({ environment: "sandbox", custodyWalletId, leaseMs: 60_000, dueBeforeMs: 0 })
    );
    if (held === null) throw new Error("wallet not claimed");
    const woken = await system(() =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    expect(woken).toBeNull();
    await system(() => repo.release({ claim: held, outcome: { kind: "synced" } }));

    const due = () =>
      system(() =>
        repo.claimDue({
          environment: "sandbox",
          wantedSinceMs: 60_000,
          staleBeforeMs: 60_000,
          leaseMs: 60_000,
          limit: 10,
        })
      );
    const [next] = await due();
    expect(next).toMatchObject({ address: WALLET_ADDRESS, status: "reading" });
    if (next === undefined) throw new Error("woken address not claimed");
    await system(() => repo.release({ claim: next, outcome: { kind: "synced" } }));
    // The claim took the wake: a sync that finishes leaves nothing due.
    expect(await due()).toEqual([]);
  });

  it("keeps a wake queued while held when a reader's claim takes the address", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    const repo = createDepositSyncsRepository(env);
    const system = <T>(work: () => Promise<T>) =>
      runWithSystemDatabaseIdentity("test:deposit-sync", work);
    const held = await system(() =>
      repo.claimWallet({ environment: "sandbox", custodyWalletId, leaseMs: 60_000, dueBeforeMs: 0 })
    );
    if (held === null) throw new Error("wallet not claimed");
    await system(() =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );
    await system(() => repo.release({ claim: held, outcome: { kind: "synced" } }));

    // A reader takes the address next: the queued chain change reopens it, so a read that then
    // fails leaves it due for the cron, whoever wants it.
    const reader = await system(() =>
      repo.claimWallet({ environment: "sandbox", custodyWalletId, leaseMs: 60_000, dueBeforeMs: 0 })
    );
    expect(reader).toMatchObject({ status: "reading" });
  });

  // Two connections to one key share the address's one sync row: whichever reads it continues the
  // same scan, and neither keeps a copy of its own to fall behind.
  it("keeps one sync row for twin wallets at one address", async () => {
    const ata = account(31);
    chain.tokenAccounts = [ata];
    chain.history.set(ata, [{ signature: sig(41), err: null, slot: 1000n }]);
    chain.missingOnce.add(sig(41));
    await syncOnce();
    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        id: "cwlt_00000000-0000-4000-8000-000000000000",
        provider: "local",
        publicKey: WALLET_ADDRESS,
      })
    );
    await afterResumeDelay();
    const repo = createDepositSyncsRepository(env);
    const claim = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      repo.claimWallet({
        environment: "sandbox",
        custodyWalletId,
        leaseMs: 60_000,
        dueBeforeMs: null,
      })
    );

    // The lower id reads it now, from the scan the first wallet left.
    expect(claim?.custodyWalletId).toBe(twin.wallet.id);
    expect(claim?.scan).toHaveProperty(ata);
    const rows = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryMany("SELECT 1 FROM wallet_deposit_syncs WHERE organization_id = ?", [ORG])
    );
    expect(rows).toHaveLength(1);
  });

  it("retains a discovered account that closes after the very first body is unavailable", async () => {
    const ata = account(0);
    chain.tokenAccounts = [ata];
    chain.history.set(ata, [{ signature: sig(11), err: null, slot: 1000n }]);
    chain.missingOnce.add(sig(11));
    chain.movements.set(sig(11), [deposit(sig(11), "0", "4")]);
    await syncOnce();
    expect((await syncRow())?.status).toBe("unread");
    chain.tokenAccounts = [];
    chain.history.set(ata, [
      { signature: sig(12), err: null, slot: 1001n },
      { signature: sig(11), err: null, slot: 1000n },
    ]);
    chain.history.set(WALLET_ADDRESS, [{ signature: sig(12), err: null, slot: 1001n }]);
    chain.movements.set(sig(12), []);
    await afterResumeDelay();
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    expect((await recordedDeposits()).map((d) => d.amount)).toEqual(["4"]);
  });

  it("retains a closed account when the resumed interval completes but the new head is missing", async () => {
    const ata = account(1);
    chain.tokenAccounts = [ata];
    const history = (ids: number[]) =>
      chain.history.set(
        ata,
        ids.map((n) => ({ signature: sig(n), err: null, slot: BigInt(n) }))
      );
    history([1]);
    for (const n of [1, 2, 3, 4, 5]) chain.movements.set(sig(n), []);
    chain.movements.set(sig(4), [deposit(sig(4), "0", "7")]);
    await syncOnce();
    chain.tokenAccounts = [];
    history([3, 2, 1]);
    chain.missingOnce.add(sig(2));
    await syncOnce();
    expect((await syncRow())?.status).toBe("reading");
    const { walletScanSchema } = await import(
      "@/db/repositories/wallet-deposit-syncs.repository.postgres"
    );
    const scan = walletScanSchema.parse((await syncRow())?.scan);
    const closed = scan[ata];
    if (!closed) throw new Error("missing prior checkpoint");
    closed.closedAt = new Date(Date.now() - 70000).toISOString();
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET scan=?::jsonb WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [JSON.stringify(scan), custodyWalletId]
      )
    );
    history([5, 4, 3, 2, 1]);
    chain.history.set(WALLET_ADDRESS, [{ signature: sig(5), err: null, slot: 5n }]);
    chain.movements.delete(sig(5));
    await afterResumeDelay();
    await syncOnce();
    expect((await syncRow())?.status).toBe("reading");
    chain.movements.set(sig(5), []);
    await afterResumeDelay();
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    expect((await recordedDeposits()).map((d) => d.amount)).toEqual(["7"]);
  });

  it("reads a new account opened after the first full sync even on twin takeover", async () => {
    setHistory([sig(1)]);
    chain.movements.set(sig(1), []);
    await syncOnce();
    expect((await syncRow())?.status).toBe("read");
    const twin = await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const seeded = await seedManagedCustodyWallet(getDb(env), {
        organizationId: ORG,
        projectId: PROJECT,
        provider: "local",
        publicKey: WALLET_ADDRESS,
      });
      await getDb(env).execute("UPDATE custody_wallets SET status = 'archived' WHERE id = ?", [
        custodyWalletId,
      ]);
      return seeded;
    });

    walletId = twin.wallet.walletId;
    await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).execute(
        "UPDATE wallet_deposit_syncs SET synced_at = now() - interval '120 days' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      )
    );
    const ata = account(12);
    chain.tokenAccounts = [ata];
    chain.history.set(
      ata,
      Array.from({ length: 250 }, (_, n) => ({
        signature: sig(2_000 + n),
        err: null,
        slot: BigInt(5_000 - n),
      }))
    );
    const oldest = sig(2_249);
    chain.movements.set(oldest, [deposit(oldest, "0", "7")]);
    chain.unlisted = "empty";
    try {
      await syncOnce(twin.wallet.id);
    } finally {
      chain.unlisted = "no-body";
    }
    const count = await runWithSystemDatabaseIdentity("test:deposit-sync", () =>
      getDb(env).queryOne<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM payment_transfers WHERE project_id=? AND signature=? AND observed_at IS NOT NULL",
        [PROJECT, oldest]
      )
    );
    expect(count?.n).toBe(1);
  });

  it("cleans up a deposit an operation claimed after a long quiet spell", async () => {
    const tx = sig(5);
    setHistory([tx]);
    chain.movements.set(tx, [deposit(tx, "0")]);
    await syncOnce();
    // Recorded a month ago, at the wallet's last sync; the operation records its signature since.
    await runWithSystemDatabaseIdentity("test:deposit-sync", async () => {
      const db = getDb(env);
      await db.execute(
        "UPDATE payment_transfers SET observed_at = now() - interval '30 days' WHERE custody_wallet_id = ? AND observed_at IS NOT NULL",
        [custodyWalletId]
      );
      await db.execute(
        "UPDATE wallet_deposit_syncs SET synced_at = now() - interval '30 days' WHERE address = (SELECT public_key FROM custody_wallets WHERE id = ?)",
        [custodyWalletId]
      );
      await db.execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           created_at, updated_at)
         VALUES ('xfr_quiet_op', ?, ?, ?, ?, ?, ?, ?, '5', 'onramp', 'inbound', 'completed', ?,
           sdp_iso_now(), sdp_iso_now())`,
        [ORG, PROJECT, custodyWalletId, walletId, SENDER, WALLET_ADDRESS, USDC, tx]
      );
    });

    await syncOnce();

    expect(await recordedDeposits()).toEqual([]);
  });
});

describe("deposit sync scan position", () => {
  const NOW = Date.parse("2026-12-16T12:00:00.000Z");
  const page = (count: number, blockTimeMs: number) =>
    Array.from({ length: count }, (_, n) => ({
      signature: sig(n),
      blockTime: BigInt(Math.floor(blockTimeMs / 1_000)),
    }));
  const first = {
    stage: "reading" as const,
    until: null,
    upper: null,
    before: null,
    first: true,
    read: 100,
    checkedAt: null,
    floor: null,
    account: "open" as const,
    closedAt: null,
    sends: true,
  };

  // A backfill reads down to its old checkpoint as an ordinary interval, uncapped, then goes on
  // below it as a first interval from the last signature it read, so the checkpoint is read too.
  it("backfills below the old checkpoint only once it has read down to it", () => {
    const old = page(DEPOSIT_SYNC_LIMITS.pageSize, NOW - DEPOSIT_SYNC_LIMITS.firstSyncCoversMs - 1);
    const [backfill] = Object.values(
      withSendsBackfill({
        [WALLET_ADDRESS]: {
          stage: "current",
          until: sig(999),
          checkedAt: new Date(NOW).toISOString(),
          account: "open",
          closedAt: null,
          sends: false,
        },
      })
    );
    expect(backfill).toMatchObject({ stage: "reading", until: sig(999), first: false });
    if (backfill?.stage !== "reading") throw new Error("not reading");
    const full = nextAddressScan(backfill, old, old.length, false, NOW);
    expect(full).toMatchObject({ done: false, state: { until: sig(999), floor: sig(999) } });
    const rest = old.slice(0, 10);
    expect(nextAddressScan(backfill, rest, rest.length, false, NOW)).toMatchObject({
      done: false,
      state: { stage: "reading", until: null, before: sig(9), first: true, floor: null },
    });
  });

  it("keeps a settled closed account until its sends are backfilled", () => {
    const closed = (sends: boolean) => ({
      stage: "current" as const,
      until: sig(1),
      checkedAt: new Date(NOW).toISOString(),
      account: "closed" as const,
      closedAt: new Date(NOW - DEPOSIT_SYNC_LIMITS.closedSettleMs).toISOString(),
      sends,
    });
    const finished = new Set(["unsent", "sent"]);
    expect(
      Object.keys(
        dropSettledClosedAccounts({ unsent: closed(false), sent: closed(true) }, finished)
      )
    ).toEqual(["unsent"]);
  });

  it("keeps a first read going until it reaches back a day", () => {
    const recent = page(DEPOSIT_SYNC_LIMITS.pageSize, NOW - 60 * 60_000);
    expect(nextAddressScan(first, recent, recent.length, false, NOW)?.done).toBe(false);
    const old = page(DEPOSIT_SYNC_LIMITS.pageSize, NOW - DEPOSIT_SYNC_LIMITS.firstSyncCoversMs - 1);
    expect(nextAddressScan(first, old, old.length, false, NOW)).toMatchObject({
      done: true,
      state: { stage: "current", checkedAt: new Date(NOW).toISOString() },
    });
  });

  it("takes token accounts part read, then never read, then least recently checked", () => {
    const done = (checkedAt: string) => ({
      stage: "current" as const,
      until: sig(1),
      checkedAt,
      account: "open" as const,
      closedAt: null,
      sends: true,
    });
    const scan = {
      [account(1)]: done("2026-12-16T10:00:00.000Z"),
      [account(2)]: done("2026-12-16T09:00:00.000Z"),
      [account(3)]: {
        stage: "reading" as const,
        until: sig(1),
        upper: sig(2),
        before: sig(3),
        first: false,
        read: 0,
        checkedAt: "2026-12-16T08:00:00.000Z",
        floor: null,
        account: "open" as const,
        closedAt: null,
        sends: true,
      },
    };
    expect(tokenAccountsToScan(scan, [account(1), account(2), account(3), account(4)])).toEqual([
      account(3),
      account(4),
      account(2),
      account(1),
    ]);
  });

  it("finishes a round once every account is read after the last full read, however long it took", () => {
    const syncedAt = new Date("2026-12-16T10:00:00.000Z");
    const read = (checkedAt: string) => ({
      stage: "current" as const,
      until: sig(1),
      checkedAt,
      account: "open" as const,
      closedAt: null,
      sends: true,
    });
    // Passes minutes apart: the first account read 3 minutes before the last.
    const rotated = {
      [account(1)]: read("2026-12-16T10:01:00.000Z"),
      [account(2)]: read("2026-12-16T10:04:00.000Z"),
    };
    expect(roundRead(rotated, [account(1), account(2)], syncedAt)).toBe(true);
    // One account last read in the previous round keeps the round open.
    const stale = { ...rotated, [account(2)]: read("2026-12-16T09:59:00.000Z") };
    expect(roundRead(stale, [account(1), account(2)], syncedAt)).toBe(false);
    // Before the first full read, read through once is enough.
    expect(roundRead(stale, [account(1), account(2)], null)).toBe(true);
  });

  it("orders checks by instant, an unreadable time first", () => {
    const done = (checkedAt: string) => ({
      stage: "current" as const,
      until: sig(1),
      checkedAt,
      account: "open" as const,
      closedAt: null,
      sends: true,
    });
    const scan = {
      // 09:30 UTC, later than 09:00Z although its text sorts first.
      [account(1)]: done("2026-12-16T08:30:00.000-01:00"),
      [account(2)]: done("2026-12-16T09:00:00.000Z"),
      [account(3)]: done("not a time"),
    };
    expect(tokenAccountsToScan(scan, [account(1), account(2), account(3)])).toEqual([
      account(3),
      account(2),
      account(1),
    ]);
  });
});

describe("toMovement", () => {
  it("keeps the outer and inner instruction of a movement into the wallet", () => {
    walletId = "wal_1";
    expect(toMovement(deposit(sig(1), "3.2"), { walletId })).toEqual([
      expect.objectContaining({ instructionIndex: 3, innerInstructionIndex: 2, amount: "5" }),
    ]);
    expect(toMovement(deposit(sig(1), "4"), { walletId })[0]?.innerInstructionIndex).toBeNull();
  });

  // A Token-2022 fee SDP cannot know leaves the amount unknown: recorded without one, not dropped.
  it("keeps a movement whose amount is unknown, without an amount", () => {
    walletId = "wal_1";
    const base = deposit(sig(1), "0");
    expect(toMovement({ ...base, row: { ...base.row, amount: null } }, { walletId })).toEqual([
      expect.objectContaining({ amount: null }),
    ]);
  });

  it("keeps a send with its direction", () => {
    walletId = "wal_1";
    expect(toMovement(send(sig(1), "0", SENDER), { walletId })).toEqual([
      expect.objectContaining({ direction: "outbound", destinationAddress: SENDER }),
    ]);
  });

  it("leaves out failed transfers and other wallets", () => {
    walletId = "wal_1";
    const base = deposit(sig(1), "0");
    expect(toMovement({ ...base, row: { ...base.row, status: "failed" } }, { walletId })).toEqual(
      []
    );
    expect(toMovement(base, { walletId: "wal_other" })).toEqual([]);
  });
});

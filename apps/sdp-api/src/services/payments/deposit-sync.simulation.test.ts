/**
 * A randomized simulation of the deposit sync (ADR 0015) against Postgres, with the chain
 * mocked. Each seed grows a wallet's history over several rounds and runs syncs through crashes,
 * stolen leases, bodies the node does not have yet, failed transactions, identical transfers in
 * one transaction, a token account whose history repeats the owner's, and SDP operations that
 * claim a transaction before or after its deposit was recorded. Once the faults stop, the
 * recorded deposits must be exactly the inbound movements no operation owns, each once, and
 * every scan must have read through its newest signature.
 */

import type { SolanaRpc } from "@sdp/rpc/solana";
import { getBase58Decoder } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import type { WalletDepositSyncsRepository } from "@/db/repositories/wallet-deposit-syncs.repository.postgres";
import type { ObservedMovement } from "@/routes/payments/transfers/observed-transfers";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { createDepositSyncsRepository, syncClaimedWallet } from "./deposit-sync";

interface ChainEntry {
  signature: string;
  err: unknown;
  slot: bigint;
}

const chain = vi.hoisted(() => ({
  /** Signature history per address, newest first. */
  history: new Map<string, ChainEntry[]>(),
  movements: new Map<string, ObservedMovement[]>(),
  /** Signatures whose body the node does not have on the next read. */
  missingOnce: new Set<string>(),
  tokenAccounts: [] as string[],
  bodyReads: 0,
}));

vi.mock("@sdp/rpc/solana", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSignaturesForAddress: vi.fn(
    async (
      _rpc: unknown,
      account: string,
      options: { limit: number; until?: string; before?: string }
    ) => {
      const all = chain.history.get(String(account)) ?? [];
      const start =
        options.before === undefined
          ? 0
          : all.findIndex((entry) => entry.signature === options.before) + 1;
      const untilIndex =
        options.until === undefined
          ? all.length
          : all.findIndex((entry) => entry.signature === options.until);
      const end = untilIndex === -1 ? all.length : untilIndex;
      return all
        .slice(start, end)
        .slice(0, options.limit)
        .map((entry) => ({
          ...entry,
          blockTime: 1_789_000_000n,
          confirmationStatus: "finalized",
          memo: null,
        }));
    }
  ),
}));

vi.mock("@/routes/payments/token-accounts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSplTokenAccountAddresses: vi.fn(async () => chain.tokenAccounts),
}));

vi.mock("@/routes/payments/transfers/observed-transfers", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readObservedMovements: vi.fn(async (entry: { signature: string }) => {
    chain.bodyReads++;
    const key = String(entry.signature);
    if (chain.missingOnce.delete(key)) return null;
    return chain.movements.get(key) ?? [];
  }),
}));

const ORG = "org_deposit_sim";
const PROJECT = `prj_${ORG}`;
const USER = "usr_deposit_sim";
const WALLET_ADDRESS = "AMX5b8Rwt5yZd3Zdyfa7QcL6BYvLPS1uUqZGVRbe6DoC";
const TOKEN_ACCOUNT = "9BvXsTHgFvS31NLpVN4hpAoHCTfwvVX1XkgFq7fJEZxY";
const SENDER = "C8gNHiN7huZr5g6foxuPZqPh2kbQHiGQUDkhcnL7CFzk";
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const SEEDS = 24;
const rpc = {} as SolanaRpc;
const system = <T>(work: () => Promise<T>) => runWithSystemDatabaseIdentity("test:sim", work);

/** mulberry32: a small seeded generator, so a failing seed replays exactly. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

let nextSignature = 1;
function sig(): string {
  const bytes = new Uint8Array(64);
  new DataView(bytes.buffer).setUint32(0, nextSignature++);
  bytes[63] = 3;
  return getBase58Decoder().decode(bytes);
}

let walletId = "";
let custodyWalletId = "";

function movement(signature: string, position: string, direction: "inbound" | "outbound") {
  return {
    position,
    row: {
      direction,
      status: "confirmed",
      wallet_id: walletId,
      signature,
      source_address: SENDER,
      destination_address: WALLET_ADDRESS,
      token: USDC,
      amount: "5",
      slot: 1,
      created_at: "2026-12-15T10:00:00.000Z",
    } as PaymentTransferRow,
  } satisfies ObservedMovement;
}

interface Expected {
  /** Every inbound movement a successful transaction made, as `signature position`. */
  inbound: Set<string>;
  owned: Set<string>;
}

/** Add `count` transactions on top of the wallet's history, some through its token account. */
function grow(next: () => number, count: number, expected: Expected): void {
  const owner = chain.history.get(WALLET_ADDRESS) ?? [];
  const token = chain.history.get(TOKEN_ACCOUNT) ?? [];
  for (let index = 0; index < count; index++) {
    const signature = sig();
    const failed = next() < 0.08;
    const entry = { signature, err: failed ? { InstructionError: [0, "x"] } : null, slot: 0n };
    owner.unshift(entry);
    if (next() < 0.3) token.unshift(entry);
    const movements: ObservedMovement[] = [];
    const roll = next();
    if (roll < 0.55) movements.push(movement(signature, "0", "inbound"));
    if (roll < 0.15) movements.push(movement(signature, "1", "inbound")); // an identical twin
    if (roll > 0.4 && roll < 0.5) movements.push(movement(signature, "2.0", "inbound")); // inner
    if (roll > 0.8) movements.push(movement(signature, "0", "outbound"));
    chain.movements.set(signature, movements);
    if (!failed) {
      for (const { row, position } of movements) {
        if (row.direction === "inbound") expected.inbound.add(`${signature} ${position}`);
      }
    }
    if (next() < 0.05) chain.missingOnce.add(signature);
  }
  chain.history.set(WALLET_ADDRESS, owner);
  chain.history.set(TOKEN_ACCOUNT, token);
}

/** An SDP operation records one of the chain's successful transactions as its own. */
async function own(next: () => number, expected: Expected): Promise<void> {
  const candidates = (chain.history.get(WALLET_ADDRESS) ?? []).filter(
    (entry) => entry.err === null && !expected.owned.has(entry.signature)
  );
  const pick = candidates[Math.floor(next() * candidates.length)];
  if (pick === undefined) return;
  expected.owned.add(pick.signature);
  await system(() =>
    getDb(env).execute(
      `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
         source_address, destination_address, token, amount, type, direction, status, signature,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '5', 'transfer', 'outbound', 'finalized', ?,
         sdp_iso_now(), sdp_iso_now())`,
      [
        `xfr_op_${nextSignature++}`,
        ORG,
        PROJECT,
        custodyWalletId,
        walletId,
        WALLET_ADDRESS,
        SENDER,
        USDC,
        pick.signature,
      ]
    )
  );
}

type Fault = "none" | "crash" | "steal";

/** A repository whose page commits fail as the fault says, after `afterPages` good pages. */
function faulty(
  repo: WalletDepositSyncsRepository,
  fault: Fault,
  afterPages: number
): WalletDepositSyncsRepository {
  let pages = 0;
  return {
    ...repo,
    async commitPage(params) {
      if (fault !== "none" && pages++ >= afterPages) {
        if (fault === "crash") throw new Error("worker crashed");
        await system(() =>
          getDb(env).execute(
            "UPDATE wallet_deposit_syncs SET lease_token = 'stolen' WHERE custody_wallet_id = ?",
            [custodyWalletId]
          )
        );
      }
      return repo.commitPage(params);
    },
  };
}

async function sync(fault: Fault = "none", afterPages = 0): Promise<void> {
  const base = createDepositSyncsRepository(env);
  // A stolen lease and a crashed worker both leave the wallet to the next claim.
  await system(() =>
    getDb(env).execute(
      `UPDATE wallet_deposit_syncs SET lease_token = NULL, lease_until = NULL
        WHERE custody_wallet_id = ?`,
      [custodyWalletId]
    )
  );
  const claim = await system(() =>
    base.claimWallet({ environment: "sandbox", custodyWalletId, leaseMs: 60_000 })
  );
  if (claim === null) throw new Error("wallet not claimed");
  await system(() => syncClaimedWallet(faulty(base, fault, afterPages), claim, rpc));
}

async function recorded(): Promise<string[]> {
  const rows = await system(() =>
    getDb(env).queryMany<{ signature: string; i: number; n: number | null }>(
      `SELECT signature, instruction_index AS i, inner_instruction_index AS n
         FROM payment_transfers WHERE custody_wallet_id = ? AND observed_at IS NOT NULL`,
      [custodyWalletId]
    )
  );
  return rows.map((row) => `${row.signature} ${row.n === null ? row.i : `${row.i}.${row.n}`}`);
}

async function scanState(): Promise<
  Record<string, { until: string | null; upper: string | null }>
> {
  const row = await system(() =>
    getDb(env).queryOne<{ scan: Record<string, { until: string | null; upper: string | null }> }>(
      "SELECT scan FROM wallet_deposit_syncs WHERE custody_wallet_id = ?",
      [custodyWalletId]
    )
  );
  return row?.scan ?? {};
}

beforeEach(async () => {
  chain.history.clear();
  chain.movements.clear();
  chain.missingOnce.clear();
  chain.tokenAccounts = [TOKEN_ACCOUNT];
  chain.bodyReads = 0;
  const db = getDb(env);
  await system(async () => {
    await db.execute(
      `INSERT INTO users (id, email, email_verified, status)
       VALUES (?, 'sim@example.com', 1, 'active') ON CONFLICT (id) DO NOTHING`,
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

describe("deposit sync simulation", () => {
  it.each(Array.from({ length: SEEDS }, (_, seed) => seed + 1))(
    "seed %i: records each unowned inbound movement exactly once through faults",
    async (seed) => {
      const next = random(seed);
      const expected: Expected = { inbound: new Set(), owned: new Set() };
      // The first sync reads the newest 200 per address, so the opening history stays under it.
      grow(next, Math.floor(next() * 150), expected);
      chain.missingOnce.clear();
      await sync();
      for (let round = 0; round < 6; round++) {
        // Some rounds add more than a sync reads in one go (three pages of a hundred).
        grow(next, Math.floor(next() * (round % 2 === 0 ? 120 : 420)), expected);
        if (next() < 0.5) await own(next, expected); // before or after its deposit is recorded
        const faultRoll = next();
        const fault: Fault = faultRoll < 0.25 ? "crash" : faultRoll < 0.4 ? "steal" : "none";
        await sync(fault, Math.floor(next() * 4));
        if (next() < 0.5) await own(next, expected);
      }
      // The faults stop; syncs run until every scan has read through its history. Each body the
      // node lacked cuts one sync short, so convergence takes at most one pass per gap.
      for (let pass = 0; pass < 200; pass++) {
        await sync();
        const state = await scanState();
        const caughtUp = [WALLET_ADDRESS, TOKEN_ACCOUNT].every(
          (account) =>
            state[account]?.upper == null &&
            (state[account]?.until ?? null) === (chain.history.get(account)?.[0]?.signature ?? null)
        );
        if (caughtUp) break;
      }

      const want = [...expected.inbound]
        .filter((key) => !expected.owned.has(key.split(" ")[0] ?? ""))
        .sort();
      const got = await recorded();
      expect(got.length, "no movement is recorded twice").toBe(new Set(got).size);
      expect(got.sort()).toEqual(want);
      const scan = await scanState();
      for (const account of [WALLET_ADDRESS, TOKEN_ACCOUNT]) {
        const newest = chain.history.get(account)?.[0]?.signature ?? null;
        expect(scan[account]?.upper ?? null, `${account} has no unfinished interval`).toBeNull();
        if (newest !== null) expect(scan[account]?.until).toBe(newest);
      }
    },
    60_000
  );

  it("reads each transaction body once per sync, though two addresses list it", async () => {
    const expected: Expected = { inbound: new Set(), owned: new Set() };
    chain.tokenAccounts = [TOKEN_ACCOUNT];
    const next = random(99);
    grow(next, 80, expected);
    chain.missingOnce.clear();
    const shared = chain.history.get(TOKEN_ACCOUNT)?.length ?? 0;

    await sync();

    expect(shared).toBeGreaterThan(0);
    const successful = (chain.history.get(WALLET_ADDRESS) ?? []).filter((e) => e.err === null);
    expect(chain.bodyReads).toBe(successful.length);
  });
});

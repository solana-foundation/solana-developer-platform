/**
 * Records deposits into project wallets in the ledger (ADR 0015).
 *
 * A wallet is synced when a reader wants it (`GET /v1/transactions` marks the project's wallets)
 * and its last sync is older than `staleAfterMs`, or when the chain watcher sees it change. Each
 * sync reads the wallet's and its token accounts' finalized signatures since the last one it
 * finished, reads each new successful transaction once, and records every movement into the wallet,
 * and every movement out of it to an address outside the project, as a `payment_transfers` row
 * with `observed_at` and its direction. A move between two of the project's wallets is recorded
 * once, inbound, by the receiving wallet's sync. A transaction an SDP operation owns is left to
 * that operation, its body unread, and a recorded movement an operation claims later is deleted.
 * Observations only: nothing here signs, sends, settles a request or notifies.
 */

// biome-ignore lint/style/noRestrictedImports: the deposit sync reads wallet signature history through the Helius-first pool
import { createClusterHistoryRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getSignaturesForAddress } from "@sdp/rpc/solana";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { address, type Signature, signature } from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import { generatePaymentTransferId } from "@/db/repositories/payments.repository";
import {
  type AddressScan,
  type ClaimedWalletSync,
  createPostgresWalletDepositSyncsRepository,
  type DepositSyncState,
  type ObservedDepositInput,
  type ReadingAddressScan,
  type ReceivingWallet,
  type WalletDepositSyncsRepository,
  type WalletScan,
} from "@/db/repositories/wallet-deposit-syncs.repository.postgres";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getSplTokenAccountMints } from "@/routes/payments/token-accounts";
import {
  MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS,
  type ObservedMovement,
  type ObservedTransferContext,
  readObservedMovements,
  SIGNATURE_HISTORY_LOOKUP_CONCURRENCY,
} from "@/routes/payments/transfers/observed-transfers";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";

export const DEPOSIT_SYNC_LIMITS = {
  /** A wanted wallet is synced again once its last sync is older than this. */
  staleAfterMs: 60_000,
  /**
   * A wallet synced within this long reads as `current`. Above `staleAfterMs` plus the cron's
   * minute, so a wallet someone keeps reading stays current between syncs.
   */
  currentWithinMs: 2 * 60_000,
  /**
   * How long after a token account is first missed from the open accounts it is still read: the
   * open-account read is `confirmed`, the history `finalized`, and finality takes under a minute.
   */
  closedSettleMs: 60_000,
  /** A read keeps its wallets wanted this long. */
  wantedForMs: 10 * 60_000,
  /** How long a worker holds a wallet; every page commit checks it still does. */
  leaseMs: 2 * 60_000,
  /** How long one cron run keeps claiming due wallets, under the minute between runs. */
  runBudgetMs: 45_000,
  /** Wallets synced at once: each worker claims one, oldest sync first, only when it starts it. */
  walletConcurrency: 3,
  /** Wallets one read marks. */
  maxWalletsPerRead: 200,
  /** `getSignaturesForAddress` page size. */
  pageSize: 100,
  /** Pages one sync reads per address; an unfinished interval resumes on the next sync. */
  pagesPerAddress: 3,
  /** Transactions one sync reads per wallet. */
  bodiesPerSync: 300,
  /**
   * The share of `bodiesPerSync` the owner's own history may take when the wallet has token
   * accounts to read, so a busy owner never starves them of their turn.
   */
  ownerBodiesShare: 0.5,
  /** Signatures a wallet's first sync reads per address at least: the history the live read showed. */
  firstSyncSignatures: 200,
  /**
   * How far back a wallet's first sync reads per address at least, whatever the count: the start
   * of any viewer's day, so Home's volume never misses a deposit of today.
   */
  firstSyncCoversMs: 24 * 60 * 60_000,
  /** How soon a part-read wallet is claimed again: its next pages, or a body the node lacked. */
  resumeAfterMs: 5_000,
} as const;

type SignatureEntry = Awaited<ReturnType<typeof getSignaturesForAddress>>[number];

export function createDepositSyncsRepository(env: Env): WalletDepositSyncsRepository {
  return createPostgresWalletDepositSyncsRepository(getDb(env));
}

/**
 * Mark a project's wallets as wanted and say how fresh their recorded deposits are. One
 * statement; reads no chain.
 */
export function requestDepositSync(
  repo: WalletDepositSyncsRepository,
  params: { organizationId: string; projectId: string; custodyWalletId: string | undefined }
): Promise<DepositSyncState> {
  return repo.markWanted({
    organizationId: params.organizationId,
    projectId: params.projectId,
    custodyWalletId: params.custodyWalletId,
    staleBeforeMs: DEPOSIT_SYNC_LIMITS.staleAfterMs,
    currentWithinMs: DEPOSIT_SYNC_LIMITS.currentWithinMs,
    maxWallets: DEPOSIT_SYNC_LIMITS.maxWalletsPerRead,
  });
}

/** The cron's run: sync the current environment's wanted wallets that are due. */
export async function syncDueWalletDeposits(env: Env): Promise<void> {
  const repo = createDepositSyncsRepository(env);
  const environment = currentClusterScope().environment;
  const startedAt = Date.now();
  // Each worker claims a wallet only when it can start it, so no lease runs out on a wallet
  // waiting its turn, and claims until nothing is due or the run's budget is spent: throughput
  // follows demand rather than a fixed count per minute.
  const worker = async (): Promise<void> => {
    while (Date.now() - startedAt < DEPOSIT_SYNC_LIMITS.runBudgetMs) {
      const [claim] = await repo.claimDue({
        environment,
        wantedSinceMs: DEPOSIT_SYNC_LIMITS.wantedForMs,
        staleBeforeMs: DEPOSIT_SYNC_LIMITS.staleAfterMs,
        leaseMs: DEPOSIT_SYNC_LIMITS.leaseMs,
        limit: 1,
      });
      if (claim === undefined) return;
      await syncClaimedWallet(repo, claim);
    }
  };
  await Promise.all(Array.from({ length: DEPOSIT_SYNC_LIMITS.walletConcurrency }, worker));
}

/**
 * A wake: sync one wallet now, unless another worker holds it. A chain change syncs it whatever
 * its last sync; a read's wake (`dueOnly`) skips a wallet that synced within `staleAfterMs`.
 */
export async function syncWalletDeposits(
  env: Env,
  custodyWalletId: string,
  options: { dueOnly: boolean }
): Promise<void> {
  const repo = createDepositSyncsRepository(env);
  const claim = await repo.claimWallet({
    environment: currentClusterScope().environment,
    custodyWalletId,
    leaseMs: DEPOSIT_SYNC_LIMITS.leaseMs,
    dueBeforeMs: options.dueOnly ? DEPOSIT_SYNC_LIMITS.staleAfterMs : null,
  });
  if (claim !== null) await syncClaimedWallet(repo, claim);
}

/**
 * Sync one claimed wallet and release it. A failure backs the wallet off and keeps every page
 * already committed; the scan resumes where it stopped.
 */
export async function syncClaimedWallet(
  repo: WalletDepositSyncsRepository,
  claim: ClaimedWalletSync
): Promise<void> {
  try {
    const outcome = await scanWallet(repo, claim);
    if (outcome.kind === "lost") {
      getLogger().warn(
        { event: "sdp_api_deposit_sync_lost", custodyWalletId: claim.custodyWalletId },
        "deposit sync lost its lease"
      );
      return;
    }
    const released = await repo.deleteClaimedDeposits(claim);
    await repo.release({
      claim,
      outcome: outcome.complete
        ? { kind: "synced" }
        : { kind: "partial", resumeAfterMs: DEPOSIT_SYNC_LIMITS.resumeAfterMs },
    });
    getLogger().info(
      {
        event: "sdp_api_deposit_sync",
        custodyWalletId: claim.custodyWalletId,
        complete: outcome.complete,
        signatures: outcome.signatures,
        transactions: outcome.transactions,
        deposits: outcome.deposits,
        gaps: outcome.gaps,
        releasedToOperations: released,
      },
      "deposit sync finished"
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await repo.release({ claim, outcome: { kind: "failed", error: message } });
    getLogger().warn(
      {
        event: "sdp_api_deposit_sync_failed",
        error: message,
        custodyWalletId: claim.custodyWalletId,
      },
      "deposit sync failed"
    );
  }
}

/** How a wallet's scan ended: another worker took the wallet, or it ran with these counts. */
const scanOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lost") }),
  z.object({
    kind: z.literal("done"),
    complete: z.boolean(),
    signatures: z.number().int().nonnegative(),
    transactions: z.number().int().nonnegative(),
    deposits: z.number().int().nonnegative(),
    gaps: z.number().int().nonnegative(),
  }),
]);
type ScanOutcome = z.infer<typeof scanOutcomeSchema>;

async function scanWallet(
  repo: WalletDepositSyncsRepository,
  claim: ClaimedWalletSync
): Promise<ScanOutcome> {
  const owner = address(claim.address);
  const nowMs = Date.now();
  // A token account closed since it was last read can hold deposits its owner's history does not
  // name, and the open-account read runs at `confirmed`, ahead of the finalized history. So a
  // closed account stays in the scan as `closed`, from `closedAt`, until a read finishes `closedSettleMs`
  // after it closed; then it is dropped. One that opens again is an open account once more.
  const held = await getSplTokenAccountMints(createClusterHistoryRpc(), owner);
  const open = new Set(held.map(({ tokenAccount }) => String(tokenAccount)));
  // Only accounts in a mint a deposit is recorded in are read: anyone can open token accounts
  // for junk mints on a wallet, and reading those would crowd the real ones out of the rotation.
  const recordable = await repo.recordableMints(
    claim,
    held.map(({ mint }) => mint)
  );
  const unrecordable = new Set(
    held.filter(({ mint }) => !recordable.has(mint)).map(({ tokenAccount }) => String(tokenAccount))
  );
  const tracked = withSendsBackfill(
    withoutAccounts(trackClosedAccounts(claim.scan, String(owner), open, nowMs), unrecordable)
  );
  const tokenAccounts = [
    ...new Set([
      ...[...open].filter((account) => !unrecordable.has(account)),
      ...Object.keys(tracked).filter((account) => account !== String(owner)),
    ]),
  ];
  // A token account found after the wallet's first full read reads its whole history: it was
  // opened (or became recordable) since, so the first sync's cap would skip deposits nothing
  // else records. The cap holds while the address is `unread`, however many passes its first
  // read takes, and for an address whose scan started over (its owner has no state).
  const firstSync = claim.status === "unread" || claim.scan[String(owner)] === undefined;
  // Every account found is saved before any of its history is read, those the rotation defers
  // included: one that closes before its first page is taken stays in the scan as `closed`, so
  // its deposits are still read.
  const found = tokenAccounts.filter((account) => tracked[account] === undefined);
  const scan: WalletScan = {
    ...tracked,
    ...Object.fromEntries(
      found.map((account) => [
        account,
        { stage: "found", first: firstSync, account: "open", closedAt: null, sends: true } as const,
      ])
    ),
  };
  if (found.length > 0 && !(await repo.commitPage({ claim, deposits: [], scan }))) {
    return { kind: "lost" };
  }
  const addresses = [String(owner), ...tokenAccountsToScan(scan, tokenAccounts)];
  // A move into another wallet of the project is that wallet's inbound row, written here, so it
  // never waits on that wallet's own read (which may not reach it, or come).
  const receivers = await repo.receivingWallets(claim);
  // The owner alone: a token account resolves to the wallet through its owner, and a System
  // transfer counts only to the owner's address, never as SOL paid into a token account.
  const context: ObservedTransferContext = {
    organizationId: claim.organizationId,
    projectId: claim.projectId,
    walletIdsByAddress: new Map([[String(owner), claim.walletId]]),
    // A deposit in these is never recorded, so their fee schedules are never read.
    unrecordedMints: new Set(held.map(({ mint }) => mint).filter((mint) => !recordable.has(mint))),
    receivingAddresses: new Set(receivers.keys()),
  };
  const run: ScanRun = {
    scan,
    receivers,
    budget: DEPOSIT_SYNC_LIMITS.bodiesPerSync,
    attempted: 0,
    read: new Set(),
    signatures: 0,
    transactions: 0,
    deposits: 0,
    gaps: 0,
  };
  let complete = true;
  const finished = new Set<string>();
  // The owner reads first, from its share of the budget; what it leaves goes to the token
  // accounts, with the share held back for them.
  const reserved =
    addresses.length > 1
      ? Math.floor(DEPOSIT_SYNC_LIMITS.bodiesPerSync * (1 - DEPOSIT_SYNC_LIMITS.ownerBodiesShare))
      : 0;
  run.budget -= reserved;
  for (const [index, account] of addresses.entries()) {
    // The owner is first; the share held back opens once it is done.
    if (index === 1) run.budget += reserved;
    const capped = account === String(owner) || firstSync;
    const result = await scanAddress(repo, claim, context, run, account, capped);
    if (result === "lost") return { kind: "lost" };
    if (result === "unfinished") complete = false;
    if (result === "finished") finished.add(account);
  }
  // Current only once every token account has been read through in this round, since the
  // wallet's last full read: a wallet with more accounts than one sync reads stays part read
  // until it has rotated through all of them, however long the passes take.
  if (!roundRead(run.scan, tokenAccounts, claim.syncedAt)) complete = false;
  const settled = dropSettledClosedAccounts(run.scan, finished);
  if (settled !== run.scan) {
    run.scan = settled;
    if (!(await repo.commitPage({ claim, deposits: [], scan: run.scan }))) return { kind: "lost" };
  }
  return {
    kind: "done",
    complete,
    signatures: run.signatures,
    transactions: run.transactions,
    deposits: run.deposits,
    gaps: run.gaps,
  };
}

/** An address whose first interval is finished and that has no interval part read. */
function isReadThrough(state: AddressScan | undefined): boolean {
  return state?.stage === "current";
}

/**
 * Whether every account was read through after the wallet's last full read (`syncedAt`), or at
 * all before its first: one round of the rotation. A round finishes when its last account is
 * read, not within a fixed window, so passes a minute apart still complete it.
 */
export function roundRead(
  scan: WalletScan,
  accounts: readonly string[],
  syncedAt: Date | null
): boolean {
  return accounts.every((account) => {
    const state = scan[account];
    if (state?.stage !== "current") return false;
    if (syncedAt === null) return true;
    const checkedAtMs = parseStoredTimestamp(state.checkedAt);
    return !Number.isNaN(checkedAtMs) && checkedAtMs > syncedAt.getTime();
  });
}

/**
 * The scan with each token account missing from `open` marked `closed` (from when first missed),
 * and one open again marked `open`.
 */
export function trackClosedAccounts(
  scan: WalletScan,
  owner: string,
  open: ReadonlySet<string>,
  nowMs: number
): WalletScan {
  const next: WalletScan = {};
  for (const [account, state] of Object.entries(scan)) {
    if (account === owner) {
      next[account] = state;
    } else if (open.has(account)) {
      next[account] = { ...state, account: "open", closedAt: null };
    } else {
      next[account] = {
        ...state,
        account: "closed",
        closedAt: state.closedAt ?? new Date(nowMs).toISOString(),
      };
    }
  }
  return next;
}

/**
 * The scan without closed accounts read through at least `closedSettleMs` after they closed, by a
 * read that `finished` this sync: an interval finished on a resumed read is saved as `current`
 * before what arrived since is read, and that read can still stop at a missing body. One read
 * through without sends (a previous revision's interval this sync finished) stays until its send
 * backfill finishes: delegated sends appear only in the token account's own history.
 */
export function dropSettledClosedAccounts(
  scan: WalletScan,
  finished: ReadonlySet<string>
): WalletScan {
  const settled = Object.entries(scan).filter(([account, state]) => {
    if (!finished.has(account)) return false;
    if (
      state.stage !== "current" ||
      !state.sends ||
      state.account !== "closed" ||
      state.closedAt === null
    ) {
      return false;
    }
    const closedAtMs = parseStoredTimestamp(state.closedAt);
    const checkedAtMs = parseStoredTimestamp(state.checkedAt);
    return checkedAtMs - closedAtMs >= DEPOSIT_SYNC_LIMITS.closedSettleMs;
  });
  if (settled.length === 0) return scan;
  const dropped = new Set(settled.map(([account]) => account));
  return Object.fromEntries(Object.entries(scan).filter(([account]) => !dropped.has(account)));
}

/**
 * The scan with each address read through by a revision that did not record sends read again
 * from its newest signature, in two steps (ADR 0015). First down to the old checkpoint (`floor`),
 * uncapped: an ordinary interval above `until`, which a previous revision that takes the address
 * over finishes as its own, every deposit included. Then, from the last signature that step read,
 * a first interval back `firstSyncCoversMs` and at least `firstSyncSignatures`, the history the
 * live wallet read showed, the checkpoint read again. An interval part read by such a revision
 * finishes first, then is backfilled.
 */
export function withSendsBackfill(scan: WalletScan): WalletScan {
  let changed = false;
  const next: WalletScan = {};
  for (const [account, state] of Object.entries(scan)) {
    if (state.stage !== "current" || state.sends) {
      next[account] = state;
      continue;
    }
    changed = true;
    next[account] =
      state.until === null
        ? { ...state, sends: true }
        : {
            stage: "reading",
            until: state.until,
            upper: null,
            before: null,
            first: false,
            read: 0,
            checkedAt: state.checkedAt,
            floor: state.until,
            account: state.account,
            closedAt: state.closedAt,
            sends: true,
          };
  }
  return changed ? next : scan;
}

/** The scan without `accounts`. */
function withoutAccounts(scan: WalletScan, accounts: ReadonlySet<string>): WalletScan {
  if (!Object.keys(scan).some((account) => accounts.has(account))) return scan;
  return Object.fromEntries(Object.entries(scan).filter(([account]) => !accounts.has(account)));
}

/** An address never read: its first interval, which stops at `firstSyncSignatures`. */
const FIRST_INTERVAL: ReadingAddressScan = {
  stage: "reading",
  until: null,
  upper: null,
  before: null,
  first: true,
  read: 0,
  checkedAt: null,
  floor: null,
  account: "open",
  closedAt: null,
  sends: true,
};

/**
 * Where a sync starts an address: its part-read interval, or a new one above `until`. An address
 * never read starts its first interval, `capped` at `firstSyncSignatures`, or reads all the way
 * back when not.
 */
function intervalToRead(state: AddressScan | undefined, capped = true): ReadingAddressScan {
  if (state === undefined) return capped ? FIRST_INTERVAL : { ...FIRST_INTERVAL, first: false };
  if (state.stage === "found") {
    return {
      ...FIRST_INTERVAL,
      first: state.first,
      account: state.account,
      closedAt: state.closedAt,
    };
  }
  if (state.stage === "reading") return state;
  return {
    ...FIRST_INTERVAL,
    until: state.until,
    first: false,
    checkedAt: state.checkedAt,
    floor: null,
    account: state.account,
    closedAt: state.closedAt,
    sends: state.sends,
  };
}

/**
 * The token accounts one sync reads, at most `MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS`: those part
 * read first, then those never read, then the least recently checked. A wallet with more token
 * accounts than that rotates through all of them, a sync at a time.
 */
export function tokenAccountsToScan(scan: WalletScan, accounts: readonly string[]): string[] {
  const rank = (account: string): number => {
    const state = scan[account];
    if (state === undefined || state.stage === "found") return state?.account === "closed" ? 0 : 1;
    if (state.account === "closed") return 0;
    return isReadThrough(state) ? 2 : 0;
  };
  // An address never checked, or with a time that does not parse, counts as the oldest.
  const checkedAtMs = (account: string): number => {
    const state = scan[account];
    const checkedAt = state === undefined || state.stage === "found" ? null : state.checkedAt;
    const parsed = checkedAt == null ? Number.NaN : parseStoredTimestamp(checkedAt);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  return [...accounts]
    .sort(
      (left, right) =>
        rank(left) - rank(right) ||
        Math.sign(checkedAtMs(left) - checkedAtMs(right)) ||
        left.localeCompare(right)
    )
    .slice(0, MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS);
}

interface ScanRun {
  scan: WalletScan;
  /** The project's other wallets, by address (`toMovement`). */
  receivers: ReadonlyMap<string, ReceivingWallet>;
  /** Transaction bodies this sync may still read. */
  budget: number;
  /** Body reads this sync dispatched, whether the node had the body or not. */
  attempted: number;
  /** Signatures taken this sync: a transfer shows in the owner's and its token account's history. */
  read: Set<string>;
  signatures: number;
  transactions: number;
  deposits: number;
  /** Pages cut short at a body the node did not have yet. */
  gaps: number;
}

/**
 * Read one address from its newest finalized signature back to the last one finished, a page
 * at a time. Each page's deposits and the position after it commit together, so a crash
 * resumes at the next page. The finished point moves only when the interval is read through.
 * An interval an earlier sync started ends at the newest signature it saw then, so finishing it
 * goes on to read what arrived since before the address counts as finished.
 */
async function scanAddress(
  repo: WalletDepositSyncsRepository,
  claim: ClaimedWalletSync,
  context: ObservedTransferContext,
  run: ScanRun,
  account: string,
  capped: boolean
): Promise<"finished" | "unfinished" | "lost"> {
  const rpc = createClusterHistoryRpc();
  let state = intervalToRead(run.scan[account], capped);
  let resumed = state.upper !== null;
  for (let pages = 0; pages < DEPOSIT_SYNC_LIMITS.pagesPerAddress; pages++) {
    // A spent budget lists no more pages; the next sync starts here.
    if (run.budget <= 0 && run.attempted > 0) return "unfinished";
    const page = await getSignaturesForAddress(rpc, address(account), {
      commitment: "finalized",
      limit: DEPOSIT_SYNC_LIMITS.pageSize,
      until: state.until === null ? undefined : signature(state.until),
      before: state.before === null ? undefined : signature(state.before),
    });
    run.signatures += page.length;
    const unread = page.filter(
      (entry) => entry.err === null && !run.read.has(String(entry.signature))
    );
    // A transaction an SDP operation owns records no deposit, so its body is never read. One
    // query per page; the write checks again for an operation recorded since.
    const owned = await repo.ownedSignatures(
      claim,
      unread.map((entry) => String(entry.signature))
    );
    const { toRead, over } = withinBudget(
      page,
      unread.filter((entry) => !owned.has(String(entry.signature))),
      run
    );
    const bodies = await readBodies(toRead, context);
    // Every read dispatched is charged, whether the node had the body or not.
    run.budget -= toRead.length;
    run.attempted += toRead.length;
    run.transactions += [...bodies.values()].filter((body) => body !== null).length;
    // A finalized signature the node has no body for yet is a gap, never an empty transaction:
    // the page is taken up to it, and the next sync resumes there without backing off.
    const gap = page.findIndex((entry) => bodies.get(String(entry.signature)) === null);
    if (gap !== -1) run.gaps++;
    const cutAt = firstCut(gap, over);
    const taken = cutAt === -1 ? page : page.slice(0, cutAt);
    const deposits = taken.flatMap((entry) =>
      (bodies.get(String(entry.signature)) ?? []).flatMap((movement) =>
        toMovement(movement, claim, run.receivers)
      )
    );
    for (const entry of taken) run.read.add(String(entry.signature));

    const next = nextAddressScan(state, page, taken.length, cutAt !== -1, Date.now());
    if (next === null) return "unfinished";
    run.scan = { ...run.scan, [account]: next.state };
    state = intervalToRead(next.state);
    if (!(await repo.commitPage({ claim, deposits, scan: run.scan }))) return "lost";
    run.deposits += deposits.length;
    if (next.done && !resumed) return "finished";
    if (next.done) {
      // The new head: an interval from the newest signature down to the one just finished.
      resumed = false;
      continue;
    }
    if (cutAt !== -1) return "unfinished";
  }
  return "unfinished";
}

/**
 * The bodies of `toRead` the budget covers, and the index in `page` of the first it leaves
 * unread (-1 for none): the page is cut there. Nothing is cut before the sync's first read, so
 * every sync moves.
 */
function withinBudget(
  page: readonly SignatureEntry[],
  toRead: SignatureEntry[],
  run: ScanRun
): { toRead: SignatureEntry[]; over: number } {
  const firstOver = run.attempted > 0 ? toRead[run.budget] : undefined;
  if (firstOver === undefined) return { toRead, over: -1 };
  return { toRead: toRead.slice(0, run.budget), over: page.indexOf(firstOver) };
}

/** The earlier of two page cuts, each an index or -1 for none. */
function firstCut(left: number, right: number): number {
  if (left === -1) return right;
  return right === -1 ? left : Math.min(left, right);
}

/**
 * Where an address's scan stands after one page, of which the first `taken` signatures were read
 * (all of it unless `cut` at a gap). The interval is done only when an uncut page reaches its end
 * or the address's first interval reaches its cap: `firstSyncSignatures` read, and back past
 * `firstSyncCoversMs`. Null when nothing of the page was taken.
 */
export function nextAddressScan(
  state: ReadingAddressScan,
  page: readonly { signature: string | Signature; blockTime?: bigint | null }[],
  taken: number,
  cut: boolean,
  nowMs: number
): { state: AddressScan; done: boolean } | null {
  const last = page[taken - 1];
  if (cut && last === undefined) return null;
  const upper = state.upper ?? (page[0] === undefined ? state.until : String(page[0].signature));
  const read = state.read + taken;
  // A backfill reached its old checkpoint: it goes on below it as a first interval, from the last
  // signature read above it (none: from the newest), so the checkpoint is read again.
  if (state.floor !== null && !cut && page.length < DEPOSIT_SYNC_LIMITS.pageSize) {
    return {
      state: {
        ...state,
        until: null,
        upper,
        before: last === undefined ? state.before : String(last.signature),
        first: true,
        read,
        floor: null,
      },
      done: false,
    };
  }
  const reachedBack =
    last?.blockTime != null &&
    Number(last.blockTime) * 1_000 <= nowMs - DEPOSIT_SYNC_LIMITS.firstSyncCoversMs;
  const done =
    last === undefined ||
    (!cut &&
      (page.length < DEPOSIT_SYNC_LIMITS.pageSize ||
        (state.first && read >= DEPOSIT_SYNC_LIMITS.firstSyncSignatures && reachedBack)));
  return done
    ? {
        state: {
          stage: "current",
          until: upper,
          checkedAt: new Date(nowMs).toISOString(),
          account: state.account,
          closedAt: state.closedAt,
          sends: state.sends,
        },
        done,
      }
    : {
        state: {
          stage: "reading",
          until: state.until,
          upper,
          before: String(last.signature),
          first: state.first,
          read,
          checkedAt: state.checkedAt,
          floor: state.floor,
          account: state.account,
          closedAt: state.closedAt,
          sends: state.sends,
        },
        done,
      };
}

/**
 * Each successful signature's movements, read once with bounded concurrency; null for a signature
 * the node has no body for yet.
 */
async function readBodies(
  entries: readonly SignatureEntry[],
  context: ObservedTransferContext
): Promise<Map<string, ObservedMovement[] | null>> {
  const read = await mapWithConcurrency(
    [...entries],
    SIGNATURE_HISTORY_LOOKUP_CONCURRENCY,
    async (entry) => [String(entry.signature), await readObservedMovements(entry, context)] as const
  );
  return new Map(read);
}

/**
 * One movement of this wallet to record, in or out, or none when it is not money moving through
 * it. A move into another wallet of the project (its address, or its associated token account)
 * is recorded as that wallet's inbound row, at what it can spend: the row its own read writes,
 * so the move is one row whichever wallet is read first.
 */
export function toMovement(
  movement: ObservedMovement,
  claim: Pick<ClaimedWalletSync, "walletId">,
  receivers: ReadonlyMap<string, ReceivingWallet> = new Map()
): ObservedDepositInput[] {
  const { row, position } = movement;
  if (row.status === "failed" || row.wallet_id !== claim.walletId) return [];
  // A move to the wallet's own address (between its own accounts) is not money leaving it.
  if (row.direction === "outbound" && row.destination_address === row.source_address) return [];
  const receiver =
    row.direction === "outbound" &&
    movement.toWalletAddress === true &&
    row.destination_address !== null
      ? receivers.get(row.destination_address)
      : undefined;
  const [outer, inner] = position.split(".").map((part) => Number.parseInt(part, 10));
  if (!Number.isInteger(outer) || row.signature === null || row.source_address === null) return [];
  if (row.destination_address === null) return [];
  return [
    {
      id: generatePaymentTransferId(),
      direction: receiver === undefined ? row.direction : "inbound",
      receiver,
      signature: row.signature,
      instructionIndex: outer,
      innerInstructionIndex: inner === undefined || !Number.isInteger(inner) ? null : inner,
      sourceAddress: row.source_address,
      destinationAddress: row.destination_address,
      token: row.token,
      // A System transfer's amount is the same on both sides; a token transfer's received amount
      // leaves out a fee the mint withheld.
      amount:
        receiver === undefined || movement.receivedAmount === undefined
          ? row.amount
          : movement.receivedAmount,
      slot: row.slot,
      fee: row.fee,
      occurredAt: row.created_at,
    },
  ];
}

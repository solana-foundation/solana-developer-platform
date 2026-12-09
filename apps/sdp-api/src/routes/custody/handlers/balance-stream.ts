/**
 * `GET /internal/dashboard/wallets/:walletId/balance-stream`: one wallet's balances as
 * Server-Sent Events, pushed when the cron chain watcher sees the wallet's accounts change.
 *
 * Events:
 * - `balances`: `{ walletId, address, balances, slot }`, the balances route's shape, read live
 *   at the change's slot. Sent on connect and after each change.
 * - `status`: `{ live }`. `live: false` means no watcher holds a subscription for the wallet
 *   (none answered within `WATCH_ACK_MS`, the socket dropped, or the hint listener is down), so
 *   the page should poll until it reads `live: true` again.
 *
 * The stream ends after `STREAM_LIFETIME_MS`, under Cloud Run's request timeout; `EventSource`
 * reconnects and the connect read catches up anything missed in between. Access is checked once,
 * when the stream opens, like any wallet read.
 */

import { streamSSE } from "hono/streaming";
import type { WalletChange } from "@/db/wallet-watch-notifications";
import { resolveSdpEnvironment } from "@/lib/sdp-environment";
import type { AppContext } from "@/routes/payments/context";
import { readWalletBalanceSnapshot } from "@/routes/payments/wallet-balances/handlers";
import { resolveWalletFromParams } from "@/routes/payments/wallets";
import { getLogger } from "@/runtime/logger";
import { watchWallet } from "@/services/wallet-watch/stream-hub";

export const STREAM_LIFETIME_MS = 270_000;
const HEARTBEAT_MS = 15_000;
const WATCH_ACK_MS = 10_000;
/** A failed read is retried after 1 s, 2 s, then 4 s; past that the page polls until one lands. */
const READ_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/**
 * The wallet's balances at `slot` or later; `0n` reads at any slot. A node behind the watcher's
 * fails the read rather than answering from before the change, so the retry keeps the slot.
 *
 * @throws AppError `SERVICE_UNAVAILABLE` when the read does not land.
 */
function readAtSlot(
  c: AppContext,
  wallet: { walletId: string; publicKey: string },
  slot: bigint
): ReturnType<typeof readWalletBalanceSnapshot> {
  return readWalletBalanceSnapshot(c, wallet, slot === 0n ? undefined : Number(slot));
}

export async function streamWalletBalances(c: AppContext) {
  const { wallet } = await resolveWalletFromParams(c);
  const environment = resolveSdpEnvironment(c);
  c.header("Cache-Control", "no-store");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    let closed = false;
    let wake: (() => void) | null = null;
    /** Highest slot a change named since the last read; 0n means "re-read, any slot". */
    let pendingSlot: bigint | null = 0n;
    let live: boolean | null = null;
    let announced: boolean | null = null;
    /** Consecutive failed reads; past the retries the page is told to poll. */
    let failedReads = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const poke = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };
    // Callbacks change these between awaits, so the loop reads them through functions: a direct
    // read would keep the narrowing TypeScript took before the await.
    const takePendingSlot = (): bigint | null => {
      const slot = pendingSlot;
      pendingSlot = null;
      return slot;
    };
    const hasPendingSlot = (): boolean => pendingSlot !== null;
    const raise = (slot: bigint) => {
      pendingSlot = pendingSlot === null || slot > pendingSlot ? slot : pendingSlot;
    };
    const later = (delay: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
        poke();
      }, delay);
      timer.unref?.();
      timers.add(timer);
    };
    /** Tell the page whether to rely on pushes, once a watcher answered or its deadline passed. */
    const announce = async () => {
      if (live === null) return;
      const nowLive = live && watch.listening() && failedReads <= READ_RETRY_DELAYS_MS.length;
      if (nowLive === announced) return;
      announced = nowLive;
      await stream.writeSSE({ event: "status", data: JSON.stringify({ live: nowLive }) });
    };
    /** Read and send the balances; a failed read is retried, never dropped. */
    const send = async (slot: bigint) => {
      const startedAt = Date.now();
      try {
        const snapshot = await readAtSlot(c, wallet, slot);
        const readMs = Date.now() - startedAt;
        await stream.writeSSE({
          event: "balances",
          data: JSON.stringify({ ...snapshot, slot: slot.toString(), readMs }),
        });
        failedReads = 0;
      } catch (error) {
        getLogger().warn({ error, walletId: wallet.walletId }, "balance stream: read failed");
        const delay = READ_RETRY_DELAYS_MS[failedReads];
        failedReads += 1;
        if (delay !== undefined) later(delay, () => raise(slot));
      }
    };

    stream.onAbort(() => {
      closed = true;
      poke();
    });
    const watch = watchWallet(
      c.env,
      // SDP's own wallet id: a provider's id (`walletId`) can repeat across connections.
      { environment, walletId: wallet.id, address: wallet.publicKey },
      (change: WalletChange) => {
        if (change.kind === "watching") live = change.live;
        else raise(BigInt(change.slot));
        poke();
      }
    );
    later(WATCH_ACK_MS, () => {
      if (live === null) live = false;
    });
    later(STREAM_LIFETIME_MS, () => {
      closed = true;
    });

    try {
      while (!closed) {
        await announce();
        const slot = takePendingSlot();
        if (slot !== null) {
          await send(slot);
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, HEARTBEAT_MS).unref?.();
        });
        if (!closed && !hasPendingSlot()) {
          await stream.write(": keep-alive\n\n");
        }
      }
    } finally {
      for (const timer of timers) clearTimeout(timer);
      watch.stop();
    }
  });
}

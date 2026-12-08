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

    const poke = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };
    stream.onAbort(() => {
      closed = true;
      poke();
    });

    const watch = watchWallet(
      c.env,
      { environment, walletId: wallet.walletId, address: wallet.publicKey },
      (change: WalletChange) => {
        if (change.kind === "watching") {
          live = change.live;
        } else {
          const slot = BigInt(change.slot);
          pendingSlot = pendingSlot === null || slot > pendingSlot ? slot : pendingSlot;
        }
        poke();
      }
    );
    const ackDeadline = setTimeout(() => {
      if (live === null) live = false;
      poke();
    }, WATCH_ACK_MS);
    const lifetime = setTimeout(() => {
      closed = true;
      poke();
    }, STREAM_LIFETIME_MS);

    try {
      while (!closed) {
        const nowLive: boolean = (live as boolean | null) === true && watch.listening();
        if ((live as boolean | null) !== null && nowLive !== announced) {
          announced = nowLive;
          await stream.writeSSE({ event: "status", data: JSON.stringify({ live: nowLive }) });
        }
        if (pendingSlot !== null) {
          const slot = pendingSlot;
          pendingSlot = null;
          const startedAt = Date.now();
          try {
            const snapshot = await readWalletBalanceSnapshot(
              c,
              wallet,
              slot > 0n ? Number(slot) : undefined
            ).catch((error) =>
              // The node behind the pool may lag the watcher's: read once more at any slot.
              slot > 0n ? readWalletBalanceSnapshot(c, wallet) : Promise.reject(error)
            );
            await stream.writeSSE({
              event: "balances",
              data: JSON.stringify({
                ...snapshot,
                slot: slot.toString(),
                readMs: Date.now() - startedAt,
              }),
            });
          } catch (error) {
            getLogger().warn({ error, walletId: wallet.walletId }, "balance stream: read failed");
          }
          continue;
        }
        const heartbeat = new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, HEARTBEAT_MS).unref?.();
        });
        await heartbeat;
        if (!closed && (pendingSlot as bigint | null) === null) {
          await stream.write(": keep-alive\n\n");
        }
      }
    } finally {
      clearTimeout(ackDeadline);
      clearTimeout(lifetime);
      watch.stop();
    }
  });
}

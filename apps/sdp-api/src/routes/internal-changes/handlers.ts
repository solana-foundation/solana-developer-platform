/**
 * `GET /internal/dashboard/changes`: one project's change hints as Server-Sent Events, one stream
 * per open dashboard tab.
 *
 * Events:
 * - `change`: `{ kind, id }`. A row of that kind changed and its write committed. The page
 *   re-reads it through its own authorized read; the hint carries no state.
 * - `resync`: `{}`. The hint listener reconnected and may have missed hints, so the page
 *   re-reads everything it watches once.
 * - `status`: `{ live }`. `live: false` means hints are not flowing (the listener is down), so
 *   the page keeps its poll; pages poll in either case, a push only makes them read sooner.
 *
 * Only kinds the caller may read, in a module open to its organization, are sent: a hint names a
 * row id and when it changed. The stream
 * ends after `CHANGE_STREAM_LIFETIME_MS`, under Cloud Run's request timeout; the page reconnects.
 * Access is checked once, when the stream opens, like the balance stream.
 */

import { type Action, actionOwnerOf } from "@sdp/types/actions";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { CHANGE_KINDS, type ChangeHint, type ChangeKind } from "@/db/change-notifications";
import { requireProjectId } from "@/lib/auth";
import { resolveSdpEnvironment } from "@/lib/sdp-environment";
import { callerMayPerform } from "@/middleware/require-action";
import { isModuleInChannel } from "@/middleware/require-module";
import { watchProjectChanges } from "@/services/wallet-watch/stream-hub";
import type { Env } from "@/types/env";

export const CHANGE_STREAM_LIFETIME_MS = 270_000;
const HEARTBEAT_MS = 15_000;
/** Hints waiting on a slow reader past this become one `resync`. */
const MAX_QUEUED_HINTS = 256;

/** The read each hint kind's rows need; its owner is the module that must be open to the caller. */
const KIND_ACTIONS: Record<ChangeKind, Action> = {
  operation: "earn.read",
  payment_request: "payment_requests.read",
};

/**
 * Whether the caller may see hints of `kind`: the same checks its rows' routes make, the read
 * action and the owning module being open to the organization (release channel or preview).
 */
function mayReceive(c: Context<{ Bindings: Env }>, kind: ChangeKind): boolean {
  const action = KIND_ACTIONS[kind];
  const owner = actionOwnerOf(action);
  if (owner !== "core" && !isModuleInChannel(c, owner)) return false;
  return callerMayPerform(c, action);
}

export async function streamProjectChanges(c: Context<{ Bindings: Env }>) {
  const projectId = requireProjectId(c);
  const environment = resolveSdpEnvironment(c);
  const kinds = new Set(CHANGE_KINDS.filter((kind) => mayReceive(c, kind)));
  c.header("Cache-Control", "no-store");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    let closed = false;
    let wake: (() => void) | null = null;
    const queue: ChangeHint[] = [];
    let resync = false;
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
    const watch = watchProjectChanges(
      c.env,
      { environment, projectId },
      (hint) => {
        if (!kinds.has(hint.kind)) return;
        if (queue.length >= MAX_QUEUED_HINTS) resync = true;
        else queue.push(hint);
        poke();
      },
      () => {
        resync = true;
        poke();
      }
    );
    const lifetime = setTimeout(() => {
      closed = true;
      poke();
    }, CHANGE_STREAM_LIFETIME_MS);
    lifetime.unref?.();

    try {
      while (!closed) {
        const live = watch.listening();
        if (live !== announced) {
          announced = live;
          await stream.writeSSE({ event: "status", data: JSON.stringify({ live }) });
        }
        if (resync) {
          resync = false;
          queue.length = 0;
          await stream.writeSSE({ event: "resync", data: "{}" });
          continue;
        }
        const hint = queue.shift();
        if (hint) {
          await stream.writeSSE({
            event: "change",
            data: JSON.stringify({ kind: hint.kind, id: hint.id }),
          });
          continue;
        }
        const timedOut = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(true), HEARTBEAT_MS);
          timer.unref?.();
          wake = () => {
            clearTimeout(timer);
            resolve(false);
          };
        });
        if (!closed && timedOut) await stream.write(": keep-alive\n\n");
      }
    } finally {
      clearTimeout(lifetime);
      watch.stop();
    }
  });
}

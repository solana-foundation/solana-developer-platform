import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeHint } from "@/db/change-notifications";
import {
  CHANGE_STREAM_LIFETIME_MS,
  type ChangeStreamPorts,
  HEARTBEAT_MS,
  MAX_QUEUED_HINTS,
  pumpChangeStream,
} from "./handlers";

/** A hub watch and response the test drives: hints in, written events out. */
function harness(kinds: ChangeStreamPorts["kinds"] = new Set(["operation", "payment_request"])) {
  const events: { event: string; data: string }[] = [];
  let keepAlives = 0;
  let listening = true;
  let hint: (hint: ChangeHint) => void = () => {};
  let reconnect: () => void = () => {};
  let abort: () => void = () => {};
  let release: () => void = () => {};
  let blocked: Promise<void> | null = null;
  const stop = vi.fn();
  const ports: ChangeStreamPorts = {
    kinds,
    watch: (listener, onReconnect) => {
      hint = listener;
      reconnect = onReconnect;
      return { listening: () => listening, stop };
    },
    write: async (event, data) => {
      events.push({ event, data });
      if (blocked) await blocked;
    },
    keepAlive: async () => {
      keepAlives += 1;
    },
    onAbort: (aborted) => {
      abort = aborted;
    },
  };
  return {
    ports,
    events,
    stop,
    keepAlives: () => keepAlives,
    send: (kind: ChangeHint["kind"], id: string) =>
      hint({ environment: "sandbox", projectId: "prj_1", kind, id }),
    reconnect: () => reconnect(),
    abort: () => abort(),
    setListening: (value: boolean) => {
      listening = value;
    },
    /** Hold every write until `unblock`, as a slow reader's full socket does. */
    block: () => {
      blocked = new Promise((resolve) => {
        release = resolve;
      });
    },
    unblock: () => {
      blocked = null;
      release();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("pumpChangeStream", () => {
  it("announces the listener's state and forwards only the kinds the caller may read", async () => {
    const h = harness(new Set(["payment_request"]));
    const done = pumpChangeStream(h.ports);
    await vi.advanceTimersByTimeAsync(0);
    h.send("operation", "op_1");
    h.send("payment_request", "preq_1");
    await vi.advanceTimersByTimeAsync(0);
    h.abort();
    await done;

    expect(h.events).toEqual([
      { event: "status", data: '{"live":true}' },
      { event: "change", data: '{"kind":"payment_request","id":"preq_1"}' },
    ]);
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it("reports the listener going down and back up, and resyncs after it reconnects", async () => {
    const h = harness();
    const done = pumpChangeStream(h.ports);
    await vi.advanceTimersByTimeAsync(0);
    h.setListening(false);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    h.setListening(true);
    h.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    h.abort();
    await done;

    expect(h.events.map(({ event, data }) => `${event} ${data}`)).toEqual([
      'status {"live":true}',
      'status {"live":false}',
      'status {"live":true}',
      "resync {}",
    ]);
  });

  it("collapses hints a slow reader leaves past the queue bound into one resync", async () => {
    const h = harness();
    const done = pumpChangeStream(h.ports);
    await vi.advanceTimersByTimeAsync(0);
    h.block();
    h.send("operation", "op_first");
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i <= MAX_QUEUED_HINTS; i += 1) h.send("operation", `op_${i}`);
    h.unblock();
    await vi.advanceTimersByTimeAsync(0);
    h.abort();
    await done;

    expect(h.events.map(({ event }) => event)).toEqual(["status", "change", "resync"]);
  });

  it("keeps a quiet stream alive every heartbeat and ends it at its lifetime", async () => {
    const h = harness();
    const done = pumpChangeStream(h.ports);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS - 1);
    expect(h.keepAlives()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.keepAlives()).toBe(1);
    await vi.advanceTimersByTimeAsync(CHANGE_STREAM_LIFETIME_MS - HEARTBEAT_MS);
    await done;

    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.keepAlives()).toBe(Math.floor(CHANGE_STREAM_LIFETIME_MS / HEARTBEAT_MS) - 1);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInClusterScope } from "./scope";
import { type AccountWatchConnector, createClusterAccountWatcher } from "./subscriptions";

type Listener = (event: { data?: unknown }) => void;

class FakeSocket {
  sent: { id: number; method: string; params: unknown[] }[] = [];
  private listeners = new Map<string, Listener[]>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {}
  emit(type: string, data?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
  subscribes(): { id: number; method: string }[] {
    return this.sent.filter((message) => message.method.endsWith("Subscribe"));
  }
  /** Confirm every subscribe sent so far with ids 100, 101, … in send order. */
  confirmAll() {
    this.subscribes().forEach((message, index) => {
      this.emit("message", JSON.stringify({ jsonrpc: "2.0", id: message.id, result: 100 + index }));
    });
  }
  notify(subscription: number, slot: number) {
    this.emit(
      "message",
      JSON.stringify({
        jsonrpc: "2.0",
        method: "accountNotification",
        params: { subscription, result: { context: { slot }, value: null } },
      })
    );
  }
}

function fakeConnector(): { connector: AccountWatchConnector; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    connector: {
      endpoints: () => [{ provider: "default", httpUrl: "http://127.0.0.1:1", wsUrl: "ws://x/" }],
      prove: async () => {},
      open: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        // SAFETY: the watcher uses only addEventListener, send and close, which FakeSocket implements.
        return socket as unknown as WebSocket;
      },
    },
  };
}

function inDevnetScope<T>(work: () => T): T {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, work);
}

describe("createClusterAccountWatcher", () => {
  it("shares one subscription per account across keys and debounces each key", async () => {
    const { connector, sockets } = fakeConnector();
    const changed: [string, bigint][] = [];
    const watcher = inDevnetScope(() =>
      createClusterAccountWatcher(
        { changed: (key, slot) => changed.push([key, slot]), resynced: () => {}, failed: () => {} },
        { connector, debounceMs: 20 }
      )
    );
    await sleep(0);
    const socket = sockets[0];
    assert.ok(socket, "socket opened");
    socket.emit("open");
    watcher.watch("a", { accounts: ["acct1"] });
    watcher.watch("b", { accounts: ["acct1"] });
    assert.equal(socket.subscribes().length, 1);
    socket.confirmAll();
    socket.notify(100, 10);
    socket.notify(100, 12);
    await sleep(40);
    assert.deepEqual(changed, [
      ["a", 12n],
      ["b", 12n],
    ]);
    watcher.unwatch("a");
    assert.equal(socket.sent.filter((m) => m.method === "accountUnsubscribe").length, 0);
    watcher.unwatch("b");
    assert.deepEqual(
      socket.sent.filter((m) => m.method === "accountUnsubscribe").map((m) => m.params),
      [[100]]
    );
    watcher.close();
  });

  it("re-sends every subscription after a reconnect and reports the resync", async () => {
    const { connector, sockets } = fakeConnector();
    const resynced: (readonly string[])[] = [];
    let failures = 0;
    const watcher = inDevnetScope(() =>
      createClusterAccountWatcher(
        {
          changed: () => {},
          resynced: (keys) => resynced.push(keys),
          failed: () => {
            failures += 1;
          },
        },
        { connector }
      )
    );
    await sleep(0);
    const first = sockets[0];
    assert.ok(first, "socket opened");
    first.emit("open");
    watcher.watch("wallet", { accounts: ["acct1"], mentions: ["owner"] });
    first.confirmAll();
    first.emit("close");
    assert.equal(failures, 1);
    await sleep(1_050);
    const second = sockets[1];
    assert.ok(second, "socket opened");
    second.emit("open");
    assert.deepEqual(
      second
        .subscribes()
        .map((m) => m.method)
        .sort(),
      ["accountSubscribe", "logsSubscribe"]
    );
    assert.deepEqual(resynced.at(-1), ["wallet"]);
    watcher.close();
  });

  it("refuses a watch that would pass the subscription ceiling", async () => {
    const { connector } = fakeConnector();
    const watcher = inDevnetScope(() =>
      createClusterAccountWatcher(
        { changed: () => {}, resynced: () => {}, failed: () => {} },
        { connector, maxSubscriptions: 2 }
      )
    );
    assert.equal(watcher.watch("a", { accounts: ["x", "y"] }), true);
    assert.equal(watcher.watch("b", { accounts: ["z"] }), false);
    assert.equal(watcher.watch("b", { accounts: ["x"] }), true);
    assert.equal(watcher.subscriptionCount(), 2);
    watcher.close();
  });

  it("retries a refused subscribe and reports the key watched only once confirmed", async () => {
    const { connector, sockets } = fakeConnector();
    const watched: string[] = [];
    const watcher = inDevnetScope(() =>
      createClusterAccountWatcher(
        {
          changed: () => {},
          watched: (key) => watched.push(key),
          resynced: () => {},
          failed: () => {},
        },
        { connector }
      )
    );
    await sleep(0);
    const socket = sockets[0];
    assert.ok(socket, "socket opened");
    socket.emit("open");
    watcher.watch("wallet", { accounts: ["acct1"] });
    const [first] = socket.subscribes();
    assert.ok(first);
    socket.emit(
      "message",
      JSON.stringify({ jsonrpc: "2.0", id: first.id, error: { code: -32602, message: "no" } })
    );
    assert.equal(watcher.watching("wallet"), false);
    await sleep(1_050);
    const retried = socket.subscribes().at(-1);
    assert.ok(retried && retried.id !== first.id, "re-sent after a refusal");
    socket.emit("message", JSON.stringify({ jsonrpc: "2.0", id: retried.id, result: 7 }));
    assert.equal(watcher.watching("wallet"), true);
    assert.deepEqual(watched, ["wallet"]);
    socket.emit("message", "null");
    watcher.close();
  });
});

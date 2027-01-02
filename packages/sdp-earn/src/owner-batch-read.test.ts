import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  type OwnerHoldingReadSteps,
  readOwnerHoldings,
  toOwnerPositionsRead,
} from "./owner-batch-read";
import type { EarnVaultPositionSnapshot } from "./types";

interface Holding {
  name: string;
  accounts: readonly string[];
}

const holding = (name: string, count: number, shared: readonly string[] = []): Holding => ({
  name,
  accounts: [...shared, ...Array.from({ length: count }, (_, index) => `${name}-${index}`)],
});

function recorder(
  holdings: readonly Holding[],
  fetchDelay: (accounts: string[]) => number = () => 1
) {
  const requests: string[][] = [];
  const failed = new Error("request failed");
  let inFlight = 0;
  let peak = 0;
  const steps: OwnerHoldingReadSteps<Holding, Holding, ReadonlySet<string>, string> = {
    holdings,
    assertActive: () => undefined,
    derive: (held) => held,
    fetch: async (accounts) => {
      requests.push(accounts);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(fetchDelay(accounts));
      inFlight -= 1;
      if (accounts.includes("fail-0")) throw failed;
      return new Set(accounts);
    },
    read: (held, batch) => {
      if (!held.accounts.every((account) => batch.has(account))) throw new Error("split holding");
      return held.name;
    },
    isolate: (read) => read(),
  };
  return { requests, steps, failed, peak: () => peak };
}

const values = (results: Array<PromiseSettledResult<string>>) =>
  results.map((result) => (result.status === "fulfilled" ? result.value : result.reason));

describe("readOwnerHoldings", () => {
  it("caps a request at 100 distinct accounts without splitting a holding", async () => {
    const holdings = Array.from({ length: 34 }, (_, index) => holding(`h${index}`, 3));
    const { requests, steps } = recorder(holdings);

    const results = await readOwnerHoldings(steps);

    assert.deepEqual(
      requests.map((request) => request.length),
      [99, 3]
    );
    assert.deepEqual(requests[1], holding("h33", 3).accounts);
    assert.deepEqual(
      values(results),
      holdings.map((held) => held.name)
    );
  });

  it("fetches an account shared by holdings in one request once", async () => {
    const holdings = Array.from({ length: 99 }, (_, index) => holding(`h${index}`, 1, ["pool"]));
    const { requests, steps } = recorder(holdings);

    await readOwnerHoldings(steps);

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.length, 100);
    assert.equal(requests[0]?.filter((account) => account === "pool").length, 1);
  });

  it("keeps at most four requests in flight", async () => {
    const holdings = Array.from({ length: 10 }, (_, index) => holding(`h${index}`, 60));
    const { requests, steps, peak } = recorder(holdings);

    await readOwnerHoldings(steps);

    assert.equal(requests.length, 10);
    assert.equal(peak(), 4);
  });

  it("hands the next request to whichever slot frees first", async () => {
    const holdings = Array.from({ length: 5 }, (_, index) => holding(`h${index}`, 60));
    const { requests, steps } = recorder(holdings, (accounts) =>
      accounts.includes("h0-0") ? 20 : 1
    );
    let requestsWhenSlowFinished = 0;

    await readOwnerHoldings({
      ...steps,
      fetch: async (accounts) => {
        const batch = await steps.fetch(accounts);
        if (accounts.includes("h0-0")) requestsWhenSlowFinished = requests.length;
        return batch;
      },
    });

    assert.equal(requestsWhenSlowFinished, 5);
  });

  it("returns one result per holding in input order when later requests finish first", async () => {
    const holdings = [holding("first", 60), holding("second", 60), holding("third", 60)];
    const { steps } = recorder(holdings, (accounts) => (accounts.includes("first-0") ? 20 : 1));

    assert.deepEqual(values(await readOwnerHoldings(steps)), ["first", "second", "third"]);
  });

  it("rejects exactly the holdings a failed request carried", async () => {
    const holdings = [holding("a", 80), holding("fail", 50), holding("b", 50), holding("c", 80)];
    const { requests, steps, failed } = recorder(holdings);

    const results = await readOwnerHoldings(steps);

    assert.equal(requests.length, 3);
    assert.deepEqual(values(results), ["a", failed, failed, "c"]);
  });

  it("rejects only the holding whose derive or read throws", async () => {
    const holdings = [
      holding("a", 1),
      holding("underived", 1),
      holding("unread", 1),
      holding("d", 1),
    ];
    const { requests, steps } = recorder(holdings);
    const deriveFailure = new Error("derive failed");
    const readFailure = new Error("read failed");

    const results = await readOwnerHoldings({
      ...steps,
      derive: (held) => {
        if (held.name === "underived") throw deriveFailure;
        return held;
      },
      read: (held, batch) => {
        if (held.name === "unread") throw readFailure;
        return steps.read(held, batch);
      },
    });

    assert.deepEqual(values(results), ["a", deriveFailure, readFailure, "d"]);
    assert.deepEqual(requests, [["a-0", "unread-0", "d-0"]]);
  });

  it("rejects only the holdings whose request or read its isolation refuses", async () => {
    const holdings = [
      holding("a", 50),
      holding("stale", 50),
      holding("lost", 60),
      holding("c", 80),
    ];
    const { steps } = recorder(holdings);
    const requestRefused = new Error("request refused");
    const readRefused = new Error("read refused");

    const results = await readOwnerHoldings({
      ...steps,
      isolate: async (read) => {
        const value = await read();
        if (value instanceof Set && value.has("lost-0")) throw requestRefused;
        if (value === "stale") throw readRefused;
        return value;
      },
    });

    assert.deepEqual(values(results), ["a", readRefused, requestRefused, "c"]);
  });

  it("rejects a holding over 100 accounts before any request and reads the rest", async () => {
    const holdings = [holding("a", 1), holding("big", 101), holding("max", 100)];
    const { requests, steps } = recorder(holdings);

    const results = await readOwnerHoldings(steps);

    assert.deepEqual(requests, [["a-0"], holding("max", 100).accounts]);
    assert.equal(results[0]?.status === "fulfilled" && results[0].value, "a");
    assert.equal(results[2]?.status === "fulfilled" && results[2].value, "max");
    assert.ok(results[1]?.status === "rejected" && results[1].reason instanceof RangeError);
  });

  it("makes no request for no holdings", async () => {
    const { requests, steps } = recorder([]);

    assert.deepEqual(await readOwnerHoldings(steps), []);
    assert.deepEqual(requests, []);
  });

  it("starts no further request once assertActive throws", async () => {
    const holdings = Array.from({ length: 10 }, (_, index) => holding(`h${index}`, 60));
    const { requests, steps } = recorder(holdings);
    const cancelled = new Error("cancelled");

    await assert.rejects(
      readOwnerHoldings({
        ...steps,
        assertActive: () => {
          if (requests.length > 0) throw cancelled;
        },
      }),
      cancelled
    );
    await delay(10);

    assert.equal(requests.length, 1);
  });

  it("runs each request's fetch and reads inside one scope call of its own", async () => {
    const holdings = [holding("a", 60), holding("b", 60), holding("c", 60)];
    const { steps } = recorder(holdings, (accounts) => (accounts.includes("a-0") ? 20 : 1));
    const scopes = new AsyncLocalStorage<number>();
    let opened = 0;
    const seen: Array<[string, number | undefined]> = [];

    const results = await readOwnerHoldings({
      ...steps,
      scope: (request) => {
        opened += 1;
        return scopes.run(opened, request);
      },
      fetch: (accounts) => {
        seen.push([`fetch ${accounts[0]}`, scopes.getStore()]);
        return steps.fetch(accounts);
      },
      read: (held, batch) => {
        seen.push([`read ${held.name}`, scopes.getStore()]);
        return steps.read(held, batch);
      },
    });

    assert.deepEqual(values(results), ["a", "b", "c"]);
    assert.equal(opened, 3);
    assert.deepEqual(
      new Map(seen),
      new Map([
        ["fetch a-0", 1],
        ["fetch b-0", 2],
        ["fetch c-0", 3],
        ["read a", 1],
        ["read b", 2],
        ["read c", 3],
      ])
    );
  });

  it("rejects with a scope's error instead of returning holdings it never read", async () => {
    const { steps } = recorder([holding("a", 1)]);
    const broken = new Error("scope failed");

    await assert.rejects(
      readOwnerHoldings({ ...steps, scope: () => Promise.reject(broken) }),
      broken
    );
  });
});

describe("toOwnerPositionsRead", () => {
  const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
  const holdings = [
    { owner: "owner-a", providerReference: "vault-1" },
    { owner: "owner-b", providerReference: "vault-2" },
  ];
  const toSnapshot = (owner: string): EarnVaultPositionSnapshot => ({
    providerReference: "vault-1",
    owner,
    cluster: "devnet",
    shares: "5",
    withdrawableShares: "5",
    tokenMint: usdc,
    shareMint: usdc,
  });
  const unreadable = (cause: unknown) => new Error("unreadable", { cause });

  it("keeps each failure's owner and providerReference beside the snapshots read", () => {
    const cause = new Error("vault missing");

    const read = toOwnerPositionsRead(
      holdings,
      [
        { status: "fulfilled", value: "owner-a" },
        { status: "rejected", reason: cause },
      ],
      toSnapshot,
      unreadable
    );

    assert.deepEqual(read, {
      snapshots: [toSnapshot("owner-a")],
      failures: [{ owner: "owner-b", providerReference: "vault-2", cause }],
    });
  });

  it("throws the unreadable error with the first cause when no holding was read", () => {
    const first = new Error("first");
    const results: Array<PromiseSettledResult<string>> = [
      { status: "rejected", reason: first },
      { status: "rejected", reason: new Error("second") },
    ];

    assert.throws(() => toOwnerPositionsRead(holdings, results, toSnapshot, unreadable), {
      message: "unreadable",
      cause: first,
    });
  });

  it("returns empty lists for no holdings", () => {
    assert.deepEqual(toOwnerPositionsRead([], [], toSnapshot, unreadable), {
      snapshots: [],
      failures: [],
    });
  });
});

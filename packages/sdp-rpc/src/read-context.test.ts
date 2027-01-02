import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { address, createSolanaRpcFromTransport, type RpcTransport } from "@solana/kit";
import {
  captureRpcReadSlots,
  contextAwareRpcFetch,
  currentMinimumRpcSlot,
  observeRpcRead,
  prepareRpcRead,
  readFloor,
  readStamp,
  withMinimumRpcSlot,
  withOwnRpcReadScope,
  withReadFloor,
  withRpcReadContext,
  withRpcReadContextFetch,
} from "./read-context";

const request = {
  jsonrpc: "2.0",
  id: 1,
  method: "getMultipleAccounts",
  params: [["account"], { encoding: "base64", commitment: "finalized" }],
};
const answer = (slot: number | bigint) => ({ result: { context: { slot }, value: [] } });

describe("confirmed balance read contexts", () => {
  it("captures the oldest and newest account banks without extra calls or a new minimum", async () => {
    let calls = 0;
    const send = withRpcReadContextFetch(async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), request);
      calls++;
      return Response.json(answer(calls === 1 ? 107 : 105));
    });
    const batch = await captureRpcReadSlots(async () => {
      await Promise.all(
        [1, 2].map(() => send("https://rpc.example", { body: JSON.stringify(request) }))
      );
      observeRpcRead({ method: "getSlot" }, { result: 120 });
      assert.equal(currentMinimumRpcSlot(), undefined);
    });
    assert.equal(calls, 2);
    assert.deepEqual(batch.slots, { oldest: 105, newest: 107 });
    const incomplete = await captureRpcReadSlots(async () => {
      observeRpcRead(request, answer(105));
      observeRpcRead(request, { result: { value: [] } });
    });
    assert.equal(incomplete.slots, undefined);
  });

  it("captures a program bank without a minimum and restores the requested array", async () => {
    const config = { commitment: "finalized", filters: [{ dataSize: 165 }] };
    const program = { ...request, method: "getProgramAccounts", params: ["program", config] };
    const accounts = [{ pubkey: "account" }];
    const send = withRpcReadContextFetch(async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        ...program,
        params: ["program", { ...config, withContext: true }],
      });
      return Response.json({ result: { context: { slot: 102 }, value: accounts } });
    });
    const batch = await captureRpcReadSlots(async () => {
      const response = await send("https://rpc.example", { body: JSON.stringify(program) });
      return response.json();
    });
    assert.deepEqual(batch, { value: { result: accounts }, slots: { oldest: 102, newest: 102 } });
  });

  it("captures slots inside a minimum-slot scope without weakening its guard", async () => {
    const read = (slot: number) =>
      captureRpcReadSlots(() =>
        withMinimumRpcSlot(100, async () => {
          observeRpcRead(request, answer(slot));
          return "balance";
        })
      );
    assert.deepEqual(await read(101), { value: "balance", slots: { oldest: 101, newest: 101 } });
    await assert.rejects(read(99), /behind/);
  });

  it("requires a chain context instead of treating a later HTTP request as fresh", async () => {
    await assert.rejects(
      withMinimumRpcSlot(101, async () => {
        observeRpcRead(request, answer(100));
        return "old balance";
      }),
      /behind/
    );
    await assert.rejects(
      withMinimumRpcSlot(101, async () => "cached balance"),
      /did not establish/
    );
  });

  it("allows unchanged balances once the returned slot covers the confirmation", async () => {
    const result = await withMinimumRpcSlot(101, async () => {
      observeRpcRead(request, answer(101n));
      return "10.00";
    });
    assert.equal(result, "10.00");
  });

  it("enforces the last of multiple same-vault confirmations", async () => {
    await assert.rejects(
      withMinimumRpcSlot(103, async () => observeRpcRead(request, answer(102))),
      /behind/
    );
    await withMinimumRpcSlot(103, async () => observeRpcRead(request, answer(103)));
  });

  it("does not accept a swallowed stale read after another account read succeeded", async () => {
    await assert.rejects(
      withMinimumRpcSlot(101, async () => {
        observeRpcRead(request, answer(102));
        try {
          observeRpcRead(request, answer(100));
        } catch {
          /* provider fallback */
        }
        return "old cached valuation";
      }),
      /did not establish/
    );
  });

  it("requests confirmed account state with minContextSlot without changing unscoped calls", async () => {
    assert.equal(prepareRpcRead(request), request);
    await withMinimumRpcSlot(101, async () => {
      assert.deepEqual(prepareRpcRead(request), {
        ...request,
        params: [["account"], { encoding: "base64", commitment: "confirmed", minContextSlot: 101 }],
      });
      observeRpcRead(request, answer(101));
    });
    assert.equal(prepareRpcRead(request), request);
  });

  it("validates token-balance response slots without sending an unsupported minContextSlot", async () => {
    const token = { ...request, method: "getTokenAccountBalance", params: ["account", {}] };
    await withMinimumRpcSlot(101, async () => {
      assert.deepEqual(prepareRpcRead(token), {
        ...token,
        params: ["account", { commitment: "confirmed" }],
      });
      observeRpcRead(token, answer(101));
    });
  });

  it("isolates finalized reads from ordinary confirmations at the same slot", async () => {
    await Promise.all(
      (["confirmed", "finalized"] as const).map((commitment) =>
        withMinimumRpcSlot(
          101,
          async () => {
            await Promise.resolve();
            const prepared = prepareRpcRead({
              ...request,
              params: [["account"], { commitment: "confirmed" }],
            });
            assert.deepEqual(prepared, {
              ...request,
              params: [["account"], { commitment, minContextSlot: 101 }],
            });
            observeRpcRead(prepared, answer(101));
          },
          commitment
        )
      )
    );
  });

  it("keeps concurrent request bounds isolated", async () => {
    await Promise.all(
      [101, 202].map((slot) =>
        withMinimumRpcSlot(slot, async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          assert.deepEqual(prepareRpcRead(request), {
            ...request,
            params: [
              ["account"],
              { encoding: "base64", commitment: "confirmed", minContextSlot: slot },
            ],
          });
          observeRpcRead(request, answer(slot));
        })
      )
    );
  });

  it("rejects unvalidated batch requests even if the provider catches the error", async () => {
    await assert.rejects(
      withMinimumRpcSlot(101, async () => {
        observeRpcRead(request, answer(101));
        try {
          prepareRpcRead([request]);
        } catch {
          /* provider fallback */
        }
      }),
      /did not establish/
    );
  });

  it("validates direct JSON and web3 fetch responses instead of trusting HTTP success", async (t) => {
    const fetchMock = t.mock.method(
      globalThis,
      "fetch",
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body));
        assert.equal(payload.params[1].minContextSlot, 101);
        return Response.json(answer(100));
      }
    );
    try {
      await assert.rejects(
        withMinimumRpcSlot(101, () =>
          contextAwareRpcFetch("https://rpc.example", {
            method: "POST",
            body: JSON.stringify(request),
          })
        ),
        /behind/
      );
    } finally {
      fetchMock.mock.restore();
    }
  });

  it("requests and verifies program account contexts", async () => {
    const program = { ...request, method: "getProgramAccounts", params: ["program", {}] };
    await withMinimumRpcSlot(101, async () => {
      assert.deepEqual(prepareRpcRead(program), {
        ...program,
        params: ["program", { commitment: "confirmed", minContextSlot: 101, withContext: true }],
      });
      observeRpcRead(program, answer(101));
    });
    await assert.rejects(
      withMinimumRpcSlot(101, async () => {
        observeRpcRead(request, answer(101));
        observeRpcRead(program, { result: [] });
      }),
      /behind/
    );
  });

  it("preserves the SDK array contract after validating a program-account context", async () => {
    const transport: RpcTransport = async <T>(config: Parameters<RpcTransport>[0]) => {
      assert.equal(
        (config.payload as { params: [string, { withContext: boolean }] }).params[1].withContext,
        true
      );
      return { jsonrpc: "2.0", id: 1, ...answer(101) } as T;
    };
    const rpc = createSolanaRpcFromTransport(withRpcReadContext(transport));
    await withMinimumRpcSlot(101, async () => {
      // Veda's listAssets calls .filter on this actual kit result.
      const accounts = await rpc
        .getProgramAccounts(address("11111111111111111111111111111111"), {
          encoding: "base64",
          withContext: false,
        })
        .send();
      assert.deepEqual(
        accounts.filter(() => true),
        []
      );
      const contextual = await rpc
        .getProgramAccounts(address("11111111111111111111111111111111"), {
          encoding: "base64",
          withContext: true,
        })
        .send();
      assert.equal(contextual.context.slot, 101n);
    });
  });

  it("preserves direct JSON program-account shape only after checking the slot", async (t) => {
    let slot = 101;
    const mock = t.mock.method(globalThis, "fetch", async () => Response.json(answer(slot)));
    const program = {
      ...request,
      method: "getProgramAccounts",
      params: ["program", { withContext: false }],
    };
    try {
      await withMinimumRpcSlot(101, async () => {
        const response = await contextAwareRpcFetch("https://rpc.example", {
          method: "POST",
          body: JSON.stringify(program),
        });
        assert.deepEqual(await response.json(), { result: [] });
      });
      slot = 100;
      await assert.rejects(
        withMinimumRpcSlot(101, () =>
          contextAwareRpcFetch("https://rpc.example", {
            method: "POST",
            body: JSON.stringify(program),
          })
        ),
        /behind/
      );
    } finally {
      mock.mock.restore();
    }
  });

  it("scopes reads over an injected send exactly as over the global fetch", async () => {
    const bodies: unknown[] = [];
    const read = withRpcReadContextFetch(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(answer(101));
    });
    const init = { method: "POST", body: JSON.stringify(request) };
    await read("https://rpc.example", init);
    await withMinimumRpcSlot(101, () => read("https://rpc.example", init));
    assert.deepEqual(bodies, [
      request,
      {
        ...request,
        params: [["account"], { encoding: "base64", commitment: "confirmed", minContextSlot: 101 }],
      },
    ]);
    await assert.rejects(
      withMinimumRpcSlot(102, () => read("https://rpc.example", init)),
      /behind/
    );
  });

  it("exposes the current scope's minimum slot to transports below it", async () => {
    assert.equal(currentMinimumRpcSlot(), undefined);
    await withMinimumRpcSlot(101, async () => {
      assert.equal(currentMinimumRpcSlot(), 101);
      observeRpcRead(request, answer(101));
    });
  });

  it("refuses missing, malformed and unsafe context slots", async () => {
    for (const response of [
      { result: { value: [] } },
      answer(-1),
      answer(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      await assert.rejects(
        withMinimumRpcSlot(101, async () => observeRpcRead(request, response)),
        /behind/
      );
    }
  });
});

describe("reads isolated inside a minimum-slot scope", () => {
  it("fails each unusable read alone, a swallowed failure included, and keeps its sibling", async () => {
    const answers = new Map([
      ["https://lost.example", () => Promise.reject(new Error("connection lost"))],
      ["https://busy.example", async () => new Response("Busy", { status: 503 })],
      ["https://behind.example", async () => Response.json(answer(100))],
      ["https://current.example", async () => Response.json(answer(101))],
    ]);
    const send = withRpcReadContextFetch(async (input) => {
      const respond = answers.get(String(input));
      assert.ok(respond);
      return respond();
    });

    const results = await withMinimumRpcSlot(101, () =>
      Promise.allSettled(
        [...answers.keys()].map((url) =>
          withOwnRpcReadScope(async () => {
            await send(url, { body: JSON.stringify(request) });
            return "balance";
          })
        )
      )
    );

    assert.deepEqual(
      results.map((result) =>
        result.status === "fulfilled" ? result.value : result.reason.message
      ),
      [
        "connection lost",
        "Balance read did not establish its RPC context slot",
        "RPC balance read is behind the confirmed transaction slot",
        "balance",
      ]
    );
  });

  it("does not count an isolated read that observed no bank", async () => {
    await assert.rejects(
      withMinimumRpcSlot(101, () => withOwnRpcReadScope(async () => "cached balance")),
      /did not establish/
    );
  });
});

describe("read floors", () => {
  it("stamps strictly increase", () => {
    const first = readStamp();
    const second = readStamp();
    assert.ok(second > first);
  });

  it("has no floor outside a scope and the innermost floor inside nested scopes", async () => {
    assert.equal(readFloor(), undefined);
    await withReadFloor(5, async () => {
      assert.equal(readFloor(), 5);
      await withReadFloor(9, async () => assert.equal(readFloor(), 9));
      assert.equal(readFloor(), 5);
    });
    assert.equal(readFloor(), undefined);
  });

  it("keeps concurrent scopes apart across awaits", async () => {
    const seen: Array<number | undefined> = [];
    await Promise.all([
      withReadFloor(1, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(readFloor());
      }),
      withReadFloor(2, async () => {
        seen.push(readFloor());
      }),
    ]);
    assert.deepEqual(seen.sort(), [1, 2]);
  });

  it("refuses an invalid floor", () => {
    assert.throws(() => withReadFloor(-1, async () => undefined), /Invalid read floor/);
    assert.throws(() => withReadFloor(1.5, async () => undefined), /Invalid read floor/);
  });
});

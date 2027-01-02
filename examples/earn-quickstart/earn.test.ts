import assert from "node:assert/strict";
import test from "node:test";
import { type DepositOptions, deposit, type Operation, withdraw } from "./earn.ts";

const prepared: Operation = {
  id: "op/one",
  status: "prepared",
  actionId: "opa_one",
  version: 1,
  terms: { fees: null },
  nextAction: { type: "sign_transaction", transaction: "unsigned" },
  result: null,
  error: null,
};

/** One answer: the operation's changed fields, or a 429 when `retryAfter` is set. */
type Answer = Partial<Operation> & { replayed?: boolean; retryAfter?: string };

/** Answers each path from a queue of operations and records every request. */
function fakeApi(responses: Record<string, Answer[]>) {
  const requests: Array<{ method: string; path: string; headers: Headers; body: unknown }> = [];
  const send: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({
      method: init?.method ?? "GET",
      path,
      headers: new Headers(init?.headers),
      body,
    });
    const next = responses[path]?.shift();
    if (next === undefined) return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    const { replayed, retryAfter, ...fields } = next;
    if (retryAfter !== undefined) {
      return Response.json(
        { error: { code: "RATE_LIMITED" } },
        { status: 429, headers: { "Retry-After": retryAfter } }
      );
    }
    return Response.json(
      { data: { operation: { ...prepared, ...fields } } },
      {
        status: init?.method === "POST" ? 202 : 200,
        headers: replayed ? { "Idempotent-Replayed": "true" } : undefined,
      }
    );
  };
  return { requests, send };
}

function options(send: typeof fetch, sign: DepositOptions["sign"]): DepositOptions {
  return {
    apiUrl: "https://api.example.invalid",
    apiKey: "server-key",
    deposit: {
      strategyId: "earn_strategy_one",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "10" },
    },
    idempotencyKey: "saved-key",
    sign,
    fetch: send,
    pollIntervalMs: 0,
  };
}

test("prepares, signs the exact transaction, submits and polls to completion", async () => {
  const api = fakeApi({
    "/v1/earn/deposit": [{}],
    "/v1/operations/op%2Fone/submit": [{ status: "queued", nextAction: { type: "wait" } }],
    "/v1/operations/op%2Fone": [
      { status: "submitted", nextAction: { type: "wait" } },
      { status: "completed", nextAction: null },
    ],
  });
  const signed: string[] = [];
  const result = await deposit(
    options(api.send, async (transaction, operation) => {
      assert.equal(operation.actionId, "opa_one");
      signed.push(transaction);
      return "signed-bytes";
    })
  );

  assert.equal(result.status, "completed");
  assert.deepEqual(signed, ["unsigned"]);
  assert.deepEqual(
    api.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "POST /v1/earn/deposit",
      "POST /v1/operations/op%2Fone/submit",
      "GET /v1/operations/op%2Fone",
      "GET /v1/operations/op%2Fone",
    ]
  );
  const [prepare, submit, poll] = api.requests;
  assert.equal(prepare?.headers.get("Authorization"), "Bearer server-key");
  assert.equal(prepare?.headers.get("Idempotency-Key"), "saved-key:prepare");
  assert.deepEqual(prepare?.body, options(api.send, async () => "").deposit);
  assert.equal(submit?.headers.get("Idempotency-Key"), "saved-key:submit");
  assert.deepEqual(submit?.body, {
    actionId: "opa_one",
    version: 1,
    signedTransaction: "signed-bytes",
  });
  assert.equal(poll?.headers.get("Idempotency-Key"), null);
});

test("a stale prepare replay reads the current operation before asking the wallet to sign", async () => {
  const api = fakeApi({
    "/v1/earn/deposit": [{ replayed: true }],
    "/v1/operations/op%2Fone": [
      { status: "queued", nextAction: { type: "wait" } },
      { status: "completed", nextAction: null },
    ],
  });
  const result = await deposit(
    options(api.send, async () => assert.fail("must not sign a submitted operation"))
  );
  assert.equal(result.status, "completed");
  assert.deepEqual(
    api.requests.map(({ method, path }) => `${method} ${path}`),
    ["POST /v1/earn/deposit", "GET /v1/operations/op%2Fone", "GET /v1/operations/op%2Fone"]
  );
});

test("an unsupported next action returns control without signing or polling", async () => {
  const api = fakeApi({
    "/v1/earn/deposit": [{ nextAction: { type: "refresh" } }],
  });
  const operation = await deposit(options(api.send, async () => assert.fail("must not sign")));
  assert.equal(operation.nextAction?.type, "refresh");
  assert.equal(api.requests.length, 1);
});

test("an API error stops the flow and reports the response", async () => {
  const api = fakeApi({});
  await assert.rejects(
    deposit(options(api.send, async () => "signed-bytes")),
    /SDP 404 on \/v1\/earn\/deposit: .*NOT_FOUND/
  );
  assert.equal(api.requests.length, 1);
});

test("withdraws the whole position through the same steps", async () => {
  const settled = { positionId: "position-one", settledAmount: { mint: "usdc", value: "10.02" } };
  const api = fakeApi({
    "/v1/earn/withdraw": [{}],
    "/v1/operations/op%2Fone/submit": [{ status: "completed", nextAction: null, result: settled }],
  });
  const withdrawal = { positionId: "position-one", amount: { kind: "all" as const } };
  const operation = await withdraw({
    ...options(api.send, async () => "signed-bytes"),
    withdrawal,
  });

  assert.deepEqual(operation.result, settled);
  const [prepare, submit] = api.requests;
  assert.deepEqual(prepare?.body, withdrawal);
  assert.equal(prepare?.headers.get("Idempotency-Key"), "saved-key:prepare");
  assert.equal(submit?.headers.get("Idempotency-Key"), "saved-key:submit");
});

test("waits out a 429, then sends the same request again", async () => {
  const api = fakeApi({
    "/v1/earn/deposit": [{ retryAfter: "0" }, {}],
    "/v1/operations/op%2Fone/submit": [{ status: "queued", nextAction: { type: "wait" } }],
    "/v1/operations/op%2Fone": [{ retryAfter: "0" }, { status: "completed", nextAction: null }],
  });
  const operation = await deposit(options(api.send, async () => "signed-bytes"));

  assert.equal(operation.status, "completed");
  const [refused, prepare] = api.requests;
  assert.deepEqual(prepare?.body, refused?.body);
  assert.equal(prepare?.headers.get("Idempotency-Key"), "saved-key:prepare");
  assert.equal(refused?.headers.get("Idempotency-Key"), "saved-key:prepare");
});

test("a second 429 in a row stops the flow", async () => {
  const api = fakeApi({ "/v1/earn/deposit": [{ retryAfter: "0" }, { retryAfter: "0" }] });
  await assert.rejects(
    deposit(options(api.send, async () => assert.fail("must not sign"))),
    /SDP 429 on \/v1\/earn\/deposit: .*RATE_LIMITED/
  );
  assert.equal(api.requests.length, 2);
});

test("returns the pending operation once the polls run out", async () => {
  const waiting = { status: "submitted", nextAction: { type: "wait" } };
  const api = fakeApi({
    "/v1/earn/deposit": [{}],
    "/v1/operations/op%2Fone/submit": [waiting],
    "/v1/operations/op%2Fone": [waiting, waiting, waiting],
  });
  const operation = await deposit({
    ...options(api.send, async () => "signed-bytes"),
    maxPolls: 2,
  });
  assert.equal(operation.status, "submitted");
  assert.equal(api.requests.length, 4);
});

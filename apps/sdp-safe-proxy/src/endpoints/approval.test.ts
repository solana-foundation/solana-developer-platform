import assert from "node:assert/strict";
import { it } from "node:test";
import { PRIVY_SOLANA_CAIP2 } from "@sdp/types/custody-proposals";
import {
  approvalBody,
  assertApprovalIntent,
  assertTransferIntent,
  assertWalletOwner,
  readApprovalJson,
} from "./approval";
import { matchEndpoint } from "./match";

const address = "11111111111111111111111111111111";
const terms = {
  reference_id: "transfer-1",
  amount: "1",
  source: { chain: "solana_devnet", asset: "sol" },
  destination: { address },
};
const bound = { ...terms, sdp_owner_id: "quorum", sdp_address: address };
const request = {
  provider: "privy",
  cluster: "devnet",
  method: "POST",
  path: "/v1/intents/wallets/w/transfer",
  body: JSON.stringify(bound),
};
it("accepts only scoped transfer actions and recovery queries", () => {
  assert.ok(matchEndpoint(request).allowed);
  assert.equal(
    matchEndpoint({ ...request, path: "/v1/intents/i/approve", body: "" }).allowed,
    false
  );
  const reject = matchEndpoint({ ...request, path: "/v1/intents/i/reject", body: "" });
  assert.ok(reject.allowed);
  assert.deepEqual(reject.endpoint.callers, ["cron"]);
  for (const extra of [
    { destination: { address, chain: "ethereum" } },
    { source: { chain: "ethereum", asset: "eth" } },
    { fee_configuration: {} },
    { sdp_owner_id: null },
  ]) {
    assert.equal(
      matchEndpoint({ ...request, body: JSON.stringify({ ...bound, ...extra }) }).allowed,
      false
    );
  }
  for (const path of [
    "/v1/intents",
    "/v1/intents?intent_type=RPC",
    "/v1/actions",
    "/v1/actions?include=steps",
  ]) {
    assert.equal(matchEndpoint({ ...request, path, method: "GET", body: "" }).allowed, false);
  }
  for (const path of [
    "/v1/intents?intent_type=TRANSFER&resource_id=w",
    "/v1/intents?intent_type=RPC&resource_id=w",
    "/v1/actions?reference_id=transfer-1&include=steps",
  ]) {
    assert.ok(matchEndpoint({ ...request, path, method: "GET", body: "" }).allowed);
  }
  assert.throws(() => assertTransferIntent({ intent_type: "RPC", intent_id: "i" }, "i"));
});
it("checks the current owner and removes the SDP binding before forwarding", async (t) => {
  const wallet = {
    id: "w",
    address,
    owner_id: "quorum",
    additional_signers: [],
    chain_type: "solana",
  };
  let reply: unknown = wallet;
  t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json(
      url.endsWith("/key_quorums/quorum") ? { id: "quorum", authorization_threshold: 2 } : reply
    )
  );
  const input = {
    kind: "TRANSFER",
    wallet: "w",
    cluster: "devnet",
    host: "api.privy.io",
    headers: new Headers(),
    body: request.body,
    signal: AbortSignal.timeout(5000),
  } as const;
  assert.deepEqual(JSON.parse(await approvalBody(input)), terms);
  for (const patch of [
    { id: "other" },
    { owner_id: null },
    { owner_id: "other" },
    { address: "other" },
    { additional_signers: [{}] },
    { archived_at: 1 },
  ]) {
    reply = { ...wallet, ...patch };
    await assert.rejects(approvalBody(input));
  }
  await assert.rejects(approvalBody({ ...input, cluster: "mainnet-beta" }));
});

it("requires a live quorum before creating an owned wallet and fails closed on unreadable replies", async (t) => {
  const headers = new Headers({ "privy-idempotency-key": "create-1" });
  const check = (body: string) =>
    assertWalletOwner(body, "api.privy.io", headers, AbortSignal.timeout(5000));
  let answer = Response.json({ id: "q", authorization_threshold: 1 });
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.privy.io/v1/key_quorums/q");
    assert.equal(new Headers(init.headers).has("privy-idempotency-key"), false);
    return answer;
  });
  await check("{}");
  assert.equal(fetchMock.mock.calls.length, 0);
  const body = JSON.stringify({ owner_id: "q" });
  await check(body);
  for (const bad of [
    Response.json({ id: "other", authorization_threshold: 1 }),
    Response.json({ id: "q", authorization_threshold: 0 }),
    new Response(null, { status: 503 }),
    new Response("invalid"),
  ]) {
    answer = bad;
    await assert.rejects(check(body));
  }
  await assert.rejects(readApprovalJson(Response.json("a".repeat(1024 * 1024))));
});

it("only forwards a quorum-owned, unsigned Solana RPC intent for the requested cluster", async (t) => {
  // One empty signature, a legacy header and just the fee payer, with no instructions.
  const bytes = Buffer.concat([
    Buffer.from([1]),
    Buffer.alloc(64),
    Buffer.from([1, 0, 0, 1]),
    Buffer.alloc(65),
  ]);
  const rpc = {
    method: "signAndSendTransaction",
    caip2: PRIVY_SOLANA_CAIP2.devnet,
    reference_id: "catx_00000000-0000-4000-8000-000000000000",
    params: { encoding: "base64", transaction: bytes.toString("base64") },
  };
  const requestBody = { ...rpc, sdp_owner_id: "quorum", sdp_address: address };
  const path = "/v1/intents/wallets/w/rpc";
  const match = (body: unknown) => matchEndpoint({ ...request, path, body: JSON.stringify(body) });
  const endpoint = match(requestBody);
  assert.ok(endpoint.allowed);
  assert.equal(endpoint.operation, "create_intent");
  for (const patch of [
    { method: "signTransaction" },
    { sponsor: true },
    { chain_type: "ethereum" },
    { sdp_owner_id: null },
    { reference_id: "unscoped" },
    { params: { encoding: "base64", transaction: "invalid" } },
  ])
    assert.equal(match({ ...requestBody, ...patch }).allowed, false);
  const prepare = (body: unknown) =>
    approvalBody({
      kind: "RPC",
      wallet: "w",
      cluster: "devnet",
      host: "api.privy.io",
      headers: new Headers(),
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify(body),
    });
  const wallet = {
    id: "w",
    address,
    chain_type: "solana",
    owner_id: "quorum",
    additional_signers: [],
  };
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json(
      url.endsWith("/key_quorums/quorum") ? { id: "quorum", authorization_threshold: 1 } : wallet
    )
  );
  await assert.rejects(prepare({ ...requestBody, caip2: PRIVY_SOLANA_CAIP2["mainnet-beta"] }));
  await assert.rejects(prepare({ ...requestBody, sdp_address: "2".repeat(32) }));
  bytes[1] = 1;
  await assert.rejects(
    prepare({ ...requestBody, params: { ...rpc.params, transaction: bytes.toString("base64") } })
  );
  assert.equal(fetchMock.mock.calls.length, 0);
  assert.deepEqual(JSON.parse(await prepare(requestBody)), rpc);
  const intent = {
    intent_type: "RPC",
    intent_id: "i",
    request_details: { method: "POST", body: rpc },
  };
  assertApprovalIntent(intent, "i", "devnet");
  assert.throws(() => assertApprovalIntent(intent, "another", "devnet"));
  assert.throws(() => assertApprovalIntent(intent, "i", "mainnet-beta"));
});

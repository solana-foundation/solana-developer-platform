import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
} from "@sdp/types/safe-proxy";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { SERVED_CLUSTER } from "@/test/helpers/clusters";
import {
  CREDENTIAL_ID,
  CUSTOMER_PRIVY,
  localFileStore,
  NO_DEADLINE,
  VERSION_1,
} from "@/test/helpers/credential-store";
import { createForwardApp } from "@/test/helpers/forward-app";

const wallet = {
  id: "wallet",
  chain_type: "solana",
  owner_id: null,
  additional_signers: [],
  policy_ids: ["limit"],
};
const sol = {
  field_source: "solana_system_program_instruction",
  field: "Transfer.lamports",
  operator: "lte",
  value: "1000000",
};
const rule = { method: "signTransaction", action: "ALLOW", conditions: [sol] };
const policy = { id: "limit", version: "1.0", chain_type: "solana", rules: [rule] };
const rpc = "/v1/wallets/wallet/rpc";
const body = JSON.stringify({
  chain_type: "solana",
  method: "signTransaction",
  params: { encoding: "base64", transaction: "AQ==" },
});

async function setup(t: TestContext) {
  const { store } = await localFileStore(t);
  await store.create(CREDENTIAL_ID, "privy", JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  const current: { wallet: unknown; policy: unknown } = { wallet, policy };
  const app = createForwardApp(t, {
    credentialStore: store,
    answer(call) {
      const path = new URL(call.url).pathname;
      if (path === rpc) return Response.json({ signed: true });
      if (path === "/v1/wallets/wallet") return Response.json(current.wallet);
      if (path === "/v1/policies/limit") {
        if (current.policy instanceof Response) return current.policy;
        if (current.policy instanceof Error) throw current.policy;
        return Response.json(current.policy);
      }
      throw new Error("Unexpected provider read");
    },
  });
  const sign = (payload = body) =>
    app.send(`/privy/${SERVED_CLUSTER}${rpc}`, {
      method: "POST",
      headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_1 },
      body: payload,
    });
  return { current, sign, calls: app.calls };
}

it("preflights every direct signature using the same credential, with no quorum call or cached approval", async (t) => {
  const { calls, current, sign } = await setup(t);
  const ok = await sign();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get(SAFE_PROXY_FROM_PROVIDER_HEADER), "1");
  assert.deepEqual(
    calls.map((c) => [c.method, new URL(c.url).pathname, c.body]),
    [
      ["GET", "/v1/wallets/wallet", null],
      ["GET", "/v1/policies/limit", null],
      ["POST", rpc, body],
    ]
  );
  assert.ok(calls.every((c) => c.headers["privy-app-id"] === CUSTOMER_PRIVY.appId));
  current.policy = { ...policy, rules: [rule, { ...rule, conditions: [] }] };
  const refused = await sign();
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.has(SAFE_PROXY_FROM_PROVIDER_HEADER), false);
  assert.deepEqual(await refused.json(), { error: "sdp_safe_proxy_signing_policy_unverified" });
  assert.equal(calls.length, 5);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

it("allows a mint-bound token cap with narrowly scoped helper instructions", async (t) => {
  const { current, sign } = await setup(t);
  const amount = {
    ...sol,
    field_source: "solana_token_program_instruction",
    field: "TransferChecked.amount",
  };
  const mint = {
    ...amount,
    field: "TransferChecked.mint",
    operator: "eq",
    value: wellKnownMint("USDC", SERVED_CLUSTER),
  };
  const helper = {
    field_source: "solana_program_instruction",
    field: "programId",
    operator: "in",
    value: [MEMO_PROGRAM_ADDRESS],
  };
  current.policy = {
    ...policy,
    rules: [
      { ...rule, conditions: [amount, mint] },
      { ...rule, conditions: [helper] },
    ],
  };
  assert.equal((await sign()).status, 200);
  current.policy = { ...policy, rules: [{ ...rule, conditions: [amount] }] };
  assert.equal((await sign()).status, 403);
  current.policy = {
    ...policy,
    rules: [
      rule,
      { ...rule, conditions: [{ ...helper, value: ["11111111111111111111111111111111"] }] },
    ],
  };
  assert.equal((await sign()).status, 403);
});

it("never posts for a mismatched, unprotected or quorum wallet or an arbitrary message", async (t) => {
  const { current, calls, sign } = await setup(t);
  assert.equal((await sign(JSON.stringify({ method: "signMessage" }))).status, 403);
  assert.equal(calls.length, 0);
  for (const patch of [
    { id: "other" },
    { owner_id: "quorum" },
    { owner_id: undefined },
    { additional_signers: [{}] },
    { chain_type: "ethereum" },
    { archived_at: 1 },
    { policy_ids: [] },
    { policy_ids: ["limit", "other"] },
    { policy_ids: ["../other"] },
  ]) {
    current.wallet = { ...wallet, ...patch };
    assert.equal((await sign()).status, 403);
  }
  assert.ok(calls.every((c) => c.method === "GET" && c.url.endsWith("/v1/wallets/wallet")));
});

it("requires a finite upper bound on every possible signing path and fails closed on unreadable rules", async (t) => {
  const { current, calls, sign } = await setup(t);
  const direct = (patch: Record<string, unknown>) => ({
    ...policy,
    rules: [{ ...rule, ...patch }],
  });
  for (const invalid of [
    null,
    { ...policy, id: "other" },
    { ...policy, chain_type: "ethereum" },
    { ...policy, rules: [] },
    direct({ method: "signAndSendTransaction" }),
    direct({ method: "*" }),
    direct({ action: "DENY" }),
    direct({ conditions: [{ ...sol, operator: "gte" }] }),
    direct({ conditions: [{ ...sol, field: "amount" }] }),
    ...["0", "-1", "0.2", "1e3", "18446744073709551615", "999999999999999999999"].map((value) =>
      direct({ conditions: [{ ...sol, value }] })
    ),
    new Response("denied", { status: 403 }),
    new Response("broken"),
    new Error("offline"),
  ]) {
    current.policy = invalid;
    assert.equal((await sign()).status, 403);
  }
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});

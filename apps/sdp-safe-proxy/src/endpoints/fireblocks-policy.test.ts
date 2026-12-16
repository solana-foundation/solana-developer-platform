import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
} from "@sdp/types/safe-proxy";
import { importSPKI, jwtVerify } from "jose";
import { SERVED_CLUSTER } from "@/test/helpers/clusters";
import {
  CREDENTIAL_ID,
  CUSTOMER_FIREBLOCKS,
  CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM,
  localFileStore,
  NO_DEADLINE,
  VERSION_1,
} from "@/test/helpers/credential-store";
import { TRANSFER } from "@/test/helpers/fireblocks-bodies";
import { createForwardApp } from "@/test/helpers/forward-app";

const asset = CUSTODY_CLUSTER_CONFIG[SERVED_CLUSTER].fireblocks.nativeAsset;
const transfer = { ...TRANSFER, assetId: asset };
const program = {
  operation: "PROGRAM_CALL",
  externalTxId: "operation1",
  assetId: asset,
  source: transfer.source,
  extraParameters: { programCallData: "AQ==", signOnly: false, useDurableNonce: true },
};
const allow = {
  action: "ALLOW",
  type: "TRANSFER",
  transactionType: "TRANSFER",
  asset,
  src: { ids: [[transfer.source.id, "VAULT"]] },
  amount: "0",
  amountCurrency: "NATIVE",
  amountScope: "SINGLE_TX",
};
const block = { ...allow, amount: "0.25", action: "BLOCK" };
const quorum = { allowOperatorAsAuthorizer: false, groups: [{ users: ["reviewer"], th: 1 }] };
const approval = { ...allow, action: "2-TIER", authorizationGroups: quorum };
const programRule = { ...approval, transactionType: "PROGRAM_CALL" };

async function setup(t: TestContext) {
  const { store } = await localFileStore(t);
  await store.create(CREDENTIAL_ID, "fireblocks", JSON.stringify(CUSTOMER_FIREBLOCKS), NO_DEADLINE);
  const live: { rules: unknown[]; errors: number; readStatus: number } = {
    rules: [],
    errors: 0,
    readStatus: 200,
  };
  const app = createForwardApp(t, {
    credentialStore: store,
    answer(call) {
      if (call.url.endsWith("/v1/tap/active_policy"))
        return Response.json(
          { policy: { rules: live.rules }, validation: { checkResult: { errors: live.errors } } },
          { status: live.readStatus }
        );
      return Response.json({ id: "provider-id" });
    },
  });
  const headers = { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_1 };
  const path = `/fireblocks/${SERVED_CLUSTER}/v1/transactions`;
  const send = (payload: unknown) =>
    app.send(path, { method: "POST", headers, body: JSON.stringify(payload) });
  return { calls: app.calls, live, send, read: () => app.send(`${path}/provider-id`, { headers }) };
}

it("uses a separate signed policy GET before each transfer and compares the native cap exactly", async (t) => {
  const { calls, live, send } = await setup(t);
  live.rules = [block, allow];
  assert.equal((await send(transfer)).status, 200);
  assert.equal((await send({ ...transfer, amount: "0.25000000000000000001" })).status, 403);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "POST", "GET"]
  );
  const key = await importSPKI(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  for (const call of calls) {
    const { payload } = await jwtVerify(call.headers.authorization.slice(7), key);
    assert.equal(payload.uri, new URL(call.url).pathname);
    assert.equal(payload.sub, CUSTOMER_FIREBLOCKS.apiKey);
  }
  live.rules = [allow];
  assert.equal((await send(transfer)).status, 403);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

it("rejects an Allow All path, unpaired thresholds, shadowing and unrelated rules", async (t) => {
  const { calls, live, send } = await setup(t);
  for (const rules of [
    [allow],
    [allow, block],
    [approval, allow],
    [approval, { ...allow, src: { ids: [["*", "UNKNOWN"]] } }],
    [{ ...block, amount: "0" }, allow],
    [{ ...block, dst: { ids: [["customer", "VAULT"]] } }, allow],
    [programRule],
    [{ ...approval, asset: "other" }],
    [{ ...approval, src: { ids: [["42", "VAULT"]] } }],
    [{ ...approval, authorizationGroups: { ...quorum, allowOperatorAsAuthorizer: true } }],
    [{ ...approval, authorizationGroups: { ...quorum, groups: [] } }],
    [],
  ]) {
    live.rules = rules;
    const refused = await send(transfer);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.has(SAFE_PROXY_FROM_PROVIDER_HEADER), false);
  }
  assert.ok(calls.every((c) => c.method === "GET"));
});

it("checks reviewers for program calls independently of native transfer limits", async (t) => {
  const { calls, live, send } = await setup(t);
  live.rules = [approval, programRule];
  assert.equal((await send(transfer)).status, 200);
  assert.equal((await send(program)).status, 200);
  live.rules = [block, allow].map((r) => ({ ...r, transactionType: "PROGRAM_CALL" }));
  assert.equal((await send(program)).status, 403);
  assert.equal(calls.filter((c) => c.method === "POST").length, 2);
});

it("refuses invalid or unreadable policy before dispatch but keeps tracking existing transactions", async (t) => {
  const { calls, live, send, read } = await setup(t);
  live.rules = [approval];
  live.errors = 1;
  assert.equal((await send(transfer)).status, 403);
  live.errors = 0;
  live.readStatus = 403;
  assert.equal((await send(transfer)).status, 403);
  assert.equal((await read()).status, 200);
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    ["/v1/tap/active_policy", "/v1/tap/active_policy", "/v1/transactions/provider-id"]
  );
});

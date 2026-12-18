import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { it, type TestContext } from "node:test";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import { FIREBLOCKS_SUPPORTED_ASSETS_PATH } from "@sdp/types/fireblocks";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
} from "@sdp/types/safe-proxy";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  CREDENTIAL_ID,
  CUSTOMER_FIREBLOCKS,
  localFileStore,
  NO_DEADLINE,
  VERSION_1,
  VERSION_2,
} from "@/test/helpers/credential-store";
import { TRANSFER } from "@/test/helpers/fireblocks-bodies";
import { createForwardApp, type ProviderCall } from "@/test/helpers/forward-app";

const DEVNET = "/fireblocks/devnet/v1/transactions";
const LIST = `/fireblocks/devnet${FIREBLOCKS_SUPPORTED_ASSETS_PATH}`;
const MAINNET = "/fireblocks/mainnet-beta/v1/transactions";
const USDC = {
  id: "workspace-usdc",
  type: "SOL_ASSET",
  nativeAsset: "SOL_TEST",
  issuerAddress: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
  decimals: 6,
};
const USDG = {
  ...USDC,
  id: "workspace-usdg",
  issuerAddress: WELL_KNOWN_TOKENS.USDG.mints.devnet.address,
};
const transfer = (assetId: string) => ({
  method: "POST",
  body: JSON.stringify({ ...TRANSFER, assetId }),
  headers: { "idempotency-key": TRANSFER.externalTxId },
});
const byok = (request: ReturnType<typeof transfer>, ref: string) => ({
  ...request,
  headers: { ...request.headers, [SAFE_PROXY_CREDENTIAL_REF_HEADER]: ref },
});

function holdFirstRead(t: TestContext, held: string, later: string) {
  const events = new EventEmitter();
  let reads = 0;
  const app = createForwardApp(t, {
    answer: async ({ method }) => {
      if (method === "POST") return Response.json({ id: "submitted" });
      if (++reads > 1) return new Response(later);
      events.emit("reading");
      await once(events, "resume");
      return new Response(held);
    },
  });
  return { app, reading: once(events, "reading"), resume: () => events.emit("resume") };
}

it("accepts each cluster's native asset without a catalogue read", async (t) => {
  const { store } = await localFileStore(t);
  await store.create(CREDENTIAL_ID, "fireblocks", JSON.stringify(CUSTOMER_FIREBLOCKS), NO_DEADLINE);
  const app = createForwardApp(t, { credentialStore: store });
  assert.equal((await app.send(DEVNET, transfer("SOL_TEST"))).status, 200);
  assert.equal((await app.send(MAINNET, byok(transfer("SOL"), VERSION_1))).status, 200);
  for (const [path, request] of [
    [DEVNET, transfer("SOL")],
    [MAINNET, byok(transfer("SOL_TEST"), VERSION_1)],
  ] as const) {
    const response = await app.send(path, request);
    assert.equal(response.status, 403, path);
    assert.deepEqual(await response.json(), { error: "sdp_safe_proxy_body_not_allowed" });
  }
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["POST", "POST"]
  );
});

it("reuses the preparation read for SPL and Token-2022 transfers, preserving response bytes and audit fields", async (t) => {
  const bytes = JSON.stringify([USDC, USDG], null, 2);
  const app = createForwardApp(t, {
    answer: ({ method }) =>
      method === "GET" ? new Response(bytes) : Response.json({ id: "submitted" }),
  });
  const list = await app.send(LIST);
  assert.equal(await list.text(), bytes);
  assert.equal(list.headers.get(SAFE_PROXY_FROM_PROVIDER_HEADER), "1");
  for (const asset of [USDC, USDG]) {
    const response = await app.send(DEVNET, transfer(asset.id));
    assert.equal(response.status, 200);
    assert.deepEqual(app.logged.at(-1)?.resource, { vault: TRANSFER.source.id });
  }
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "POST", "POST"]
  );
});

it("refuses unlisted, ambiguous and non-Solana assets before submission", async (t) => {
  const catalogue = [
    { ...USDC, id: "foreign", type: "ERC20" },
    { ...USDC, id: "mainnet", nativeAsset: "SOL" },
    { ...USDC, id: "bad-mint", issuerAddress: "invalid" },
    { ...USDC, id: "first" },
    { ...USDC, id: "second" },
    USDG,
    { id: USDG.id, type: "BASE_ASSET" },
  ];
  const app = createForwardApp(t, { answer: () => Response.json(catalogue) });
  for (const assetId of [
    "not-listed",
    "foreign",
    "mainnet",
    "bad-mint",
    "first",
    "second",
    USDG.id,
  ]) {
    const response = await app.send(DEVNET, transfer(assetId));
    assert.equal(response.status, 403, assetId);
    assert.equal(response.headers.has(SAFE_PROXY_FROM_PROVIDER_HEADER), false);
  }
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "GET", "GET", "GET", "GET", "GET"]
  );
});

it("keeps managed, customer versions and clusters separate and signs the lookup independently", async (t) => {
  const { store } = await localFileStore(t);
  const payload = JSON.stringify(CUSTOMER_FIREBLOCKS);
  await store.create(CREDENTIAL_ID, "fireblocks", payload, NO_DEADLINE);
  await store.addVersion(CREDENTIAL_ID, payload, NO_DEADLINE);
  let reads = 0;
  const app = createForwardApp(t, {
    credentialStore: store,
    answer: ({ method }) =>
      method === "GET"
        ? Response.json(++reads === 1 ? [USDC] : [])
        : Response.json({ id: "submitted" }),
  });
  const payment = transfer(USDC.id);
  assert.equal((await app.send(DEVNET, byok(payment, VERSION_1))).status, 200);
  assert.equal((await app.send(DEVNET, byok(payment, VERSION_2))).status, 403);
  assert.equal((await app.send(MAINNET, byok(payment, VERSION_1))).status, 403);
  assert.equal((await app.send(DEVNET, payment)).status, 403);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "POST", "GET", "GET", "GET"]
  );
  const [read, post] = app.calls;
  assert.equal(
    read.url,
    CUSTODY_CLUSTER_CONFIG.devnet.fireblocks.origin + FIREBLOCKS_SUPPORTED_ASSETS_PATH
  );
  assert.equal(read.headers["x-api-key"], CUSTOMER_FIREBLOCKS.apiKey);
  assert.equal(read.headers["idempotency-key"], undefined);
  assert.equal(read.body, null);
  assert.equal(read.redirect, "manual");
  assert.notEqual(read.headers.authorization, post.headers.authorization);
  assert.equal(post.headers["idempotency-key"], TRANSFER.externalTxId);
  assert.equal(post.body, payment.body);
});

it("never sends a transfer on an unavailable catalogue and retries the read on a later request", async (t) => {
  const answers = [
    new Response(null, { status: 302 }),
    new Response("invalid"),
    Response.json({}),
    Response.json([USDC]),
  ];
  const app = createForwardApp(t, {
    answer: ({ method }) => {
      if (method === "POST") return Response.json({ id: "submitted" });
      const answer = answers.shift();
      assert.ok(answer);
      return answer;
    },
  });
  for (let i = 0; i < 3; i++) {
    const response = await app.send(DEVNET, transfer(USDC.id));
    assert.equal(response.status, 503);
    assert.equal(response.headers.has(SAFE_PROXY_FROM_PROVIDER_HEADER), false);
    assert.deepEqual(await response.json(), {
      error: "sdp_safe_proxy_asset_catalogue_unavailable",
    });
  }
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 200);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "GET", "GET", "POST"]
  );
});

it("shares a cold read and discards the cached decision after expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  let reads = 0;
  const app = createForwardApp(t, {
    answer: async ({ method }) => {
      if (method === "POST") return Response.json({ id: "submitted" });
      reads++;
      await new Promise((resolve) => setImmediate(resolve));
      return Response.json(reads === 1 ? [USDC, USDG] : []);
    },
  });
  const results = await Promise.all(
    [USDC, USDG].map((asset) => app.send(DEVNET, transfer(asset.id)))
  );
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 200]
  );
  assert.equal(reads, 1);
  t.mock.timers.tick(300_001);
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 403);
  assert.equal(reads, 2);
});

it("uses the newer preparation catalogue when an earlier lookup returns late", async (t) => {
  const { app, reading, resume } = holdFirstRead(t, JSON.stringify([USDC]), JSON.stringify([USDG]));
  const payment = app.send(DEVNET, transfer(USDC.id));
  await reading;
  const refreshed = await app.send(LIST);
  resume();
  assert.equal(refreshed.status, 200);
  assert.equal((await payment).status, 403);
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 403);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "GET"]
  );
});

it("keeps the newer preparation catalogue when an earlier preparation read returns late", async (t) => {
  const { app, reading, resume } = holdFirstRead(t, "[]", JSON.stringify([USDC]));
  const older = app.send(LIST);
  await reading;
  assert.equal((await app.send(LIST)).status, 200);
  resume();
  assert.equal((await older).status, 200);
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 200);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "POST"]
  );
});

it("keeps a newer lookup's catalogue when an earlier preparation read returns late", async (t) => {
  const { app, reading, resume } = holdFirstRead(t, "[]", JSON.stringify([USDC]));
  const older = app.send(LIST);
  await reading;
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 200);
  resume();
  assert.equal((await older).status, 200);
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 200);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "POST", "POST"]
  );
});

it("keeps the newer preparation catalogue when an earlier preparation read fails late", async (t) => {
  const { app, reading, resume } = holdFirstRead(t, "not json", JSON.stringify([USDC]));
  const older = app.send(LIST);
  await reading;
  assert.equal((await app.send(LIST)).status, 200);
  resume();
  assert.equal((await older).status, 502);
  assert.equal((await app.send(DEVNET, transfer(USDC.id))).status, 200);
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET", "POST"]
  );
});

it("reads the catalogue again before refusing an asset added since this instance cached it", async (t) => {
  const catalogue: Array<typeof USDC | typeof USDG> = [USDG];
  const methods: string[] = [];
  const answer = ({ method }: ProviderCall) => {
    methods.push(method);
    return method === "GET" ? Response.json(catalogue) : Response.json({ id: "submitted" });
  };
  const instanceY = createForwardApp(t, { answer });
  const instanceX = createForwardApp(t, { answer });
  assert.equal((await instanceY.send(DEVNET, transfer(USDG.id))).status, 200);
  catalogue.push(USDC);
  assert.equal((await instanceX.send(LIST)).status, 200);
  assert.equal((await instanceY.send(DEVNET, transfer(USDC.id))).status, 200);
  assert.deepEqual(methods, ["GET", "POST", "GET", "GET", "POST"]);
});

it("refuses an overtaken lookup when the newer read kept no catalogue", async (t) => {
  const { app, reading, resume } = holdFirstRead(t, JSON.stringify([USDC]), "not json");
  const payment = app.send(DEVNET, transfer(USDC.id));
  await reading;
  assert.equal((await app.send(LIST)).status, 502);
  resume();
  const response = await payment;
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "sdp_safe_proxy_asset_catalogue_unavailable" });
  assert.deepEqual(
    app.calls.map((c) => c.method),
    ["GET", "GET"]
  );
});

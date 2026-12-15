import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { supportsDepositEligibility } from "#/capabilities";
import { SdpEarnError, type SdpEarnErrorCode } from "#/errors";
import type { EarnRuntimeContext } from "#/types";
import { WisdomTreeEarnClient } from "./client";
import { resetWisdomTreeTokenCache } from "./connect";

/**
 * Canonical no-network harness (see src/fetch.test.ts): `globalThis.fetch` is
 * stubbed per test and restored in `afterEach` — no test may ever reach the
 * real WisdomTree Connect API.
 */

const client = new WisdomTreeEarnClient();

const WTGXX = WISDOMTREE_FUNDS[0];
const MAINNET_USDC = wellKnownMint("USDC", "mainnet-beta");

const credential = JSON.stringify({
  clientId: "client-id",
  clientSecret: "client-secret",
  username: "api-user",
  password: "api-pass",
});

const productionCtx: EarnRuntimeContext = {
  env: { WISDOMTREE_API_KEY: credential },
  environment: "production",
};
const dataspanCtx: EarnRuntimeContext = {
  env: { ...productionCtx.env, WISDOMTREE_DATASPAN_API_KEY: "fund-data-test-key" },
  environment: "production",
};
const sandboxCtx: EarnRuntimeContext = {
  env: { WISDOMTREE_SANDBOX_API_KEY: credential },
  environment: "sandbox",
};

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

const tokenReply = { access_token: "bearer-token", expires_in: 600 };
const tradableProducts = { products: [{ exchange_code: WTGXX.exchangeCode, can_trade: true }] };
const fundNav = {
  ticker: WTGXX.exchangeCode,
  dt: "2026-12-10",
  nav: 1,
  // The issuer's observed NAV response uses thousands for AUM.
  sharesOutstanding: 714875378.9,
  aum: 714875.3789,
};

/** Queue JSON replies; extra calls replay the last reply. */
function stubConnectFetch(...replies: Array<{ status?: number; body: unknown }>) {
  let index = 0;
  return mock.method(globalThis, "fetch", async (..._args: Parameters<typeof fetch>) => {
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return jsonResponse(reply.status ?? 200, reply.body);
  });
}

type FetchMock = ReturnType<typeof stubConnectFetch>;

const requestUrl = (fetchMock: FetchMock, call = 0): string =>
  String(fetchMock.mock.calls[call].arguments[0]);

const earnError =
  (code: SdpEarnErrorCode, message?: RegExp) =>
  (error: unknown): boolean =>
    error instanceof SdpEarnError &&
    error.code === code &&
    (message === undefined || message.test(error.message));

beforeEach(() => {
  resetWisdomTreeTokenCache();
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe("capability shape", () => {
  it("reports deposit eligibility and nothing custodial", () => {
    assert.equal(supportsDepositEligibility(client), true);
  });
});

describe("listStrategies", () => {
  it("answers an empty shelf outside production without any network call", async () => {
    const fetchMock = stubConnectFetch({ body: {} });
    assert.deepEqual(await client.listStrategies(sandboxCtx), []);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("throws PROVIDER_NOT_CONFIGURED before any network call without a credential", async () => {
    const fetchMock = stubConnectFetch({ body: {} });
    await assert.rejects(
      client.listStrategies({ env: {}, environment: "production" }),
      earnError("PROVIDER_NOT_CONFIGURED", /WISDOMTREE_API_KEY/)
    );
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("throws PROVIDER_NOT_CONFIGURED on a malformed packed credential", async () => {
    await assert.rejects(
      client.listStrategies({
        env: { WISDOMTREE_API_KEY: "not-json" },
        environment: "production",
      }),
      earnError("PROVIDER_NOT_CONFIGURED", /not valid JSON/)
    );
    await assert.rejects(
      client.listStrategies({
        env: { WISDOMTREE_API_KEY: JSON.stringify({ clientId: "only" }) },
        environment: "production",
      }),
      earnError("PROVIDER_NOT_CONFIGURED", /clientSecret/)
    );
    await assert.rejects(
      client.listStrategies({
        env: { WISDOMTREE_API_KEY: "null" },
        environment: "production",
      }),
      earnError("PROVIDER_NOT_CONFIGURED", /must be a JSON object/)
    );
  });

  it("maps a tradable registry fund onto a catalogue snapshot", async () => {
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      {
        body: {
          products: [
            { exchange_code: WTGXX.exchangeCode, can_trade: true, issuer: "WisdomTree" },
            { exchange_code: "SPXUX", can_trade: true },
          ],
        },
      }
    );

    const snapshots = await client.listStrategies(productionCtx);
    assert.equal(snapshots.length, 1);
    const snapshot = snapshots[0];
    assert.deepEqual(snapshot, {
      providerReference: WTGXX.mint,
      name: WTGXX.name,
      sourceKind: "rwa",
      underlyingSource: "wtgxx",
      depositMints: [MAINNET_USDC],
      shareMint: WTGXX.mint,
      hostCluster: "mainnet-beta",
      apyType: "variable",
      liquidityTerm: "delayed",
      redemptionDelayDays: 1,
      riskMetadata: { curator: "wisdomtree" },
    });

    // OAuth password grant first, then the products read with the bearer token.
    assert.equal(fetchMock.mock.callCount(), 2);
    assert.match(requestUrl(fetchMock, 0), /\/o\/token\/$/);
    assert.match(requestUrl(fetchMock, 1), /\/api\/orders\/products$/);
    const productsInit = fetchMock.mock.calls[1].arguments[1];
    assert.equal(new Headers(productsInit?.headers).get("authorization"), "Bearer bearer-token");
  });

  it("loads dated NAV and USD AUM from DataSpan using a separate credential", async () => {
    // Sunday after the reported market date, so market closures do not block a read.
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-13T21:00:00Z") });
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: tradableProducts },
      { body: fundNav }
    );

    const [snapshot] = await client.listStrategies(dataspanCtx);
    assert.deepEqual(snapshot?.riskMetadata, {
      curator: "wisdomtree",
      tvlUsd: 714_875_378.9,
    });
    assert.equal(snapshot?.currentApy, undefined);
    assert.equal(fetchMock.mock.callCount(), 3);
    assert.equal(
      requestUrl(fetchMock, 2),
      "https://dataspanapi.wisdomtree.com/funddetails/nav/?ticker=WTGXX"
    );
    const init = fetchMock.mock.calls[2].arguments[1];
    assert.ok(init);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-wt-dataspan-key"), "fund-data-test-key");
    assert.equal(headers.get("authorization"), null);
    assert.equal(init.redirect, "error");
  });

  it("accepts documented millions only when the issuer fields corroborate the scale", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T00:00:00Z") });
    stubConnectFetch(
      { body: tokenReply },
      { body: tradableProducts },
      { body: { ...fundNav, aum: 9.99, sharesOutstanding: 9_990_000 } }
    );
    const [snapshot] = await client.listStrategies(dataspanCtx);
    assert.equal(snapshot?.riskMetadata?.tvlUsd, 9_990_000);
  });

  for (const [aum, tvlUsd] of [
    [9_999, 9_999_000],
    [10_001, 10_001_000],
  ] as const) {
    it(`accepts DataSpan AUM ${aum} at the one-basis-point tolerance boundary`, async () => {
      mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T00:00:00Z") });
      stubConnectFetch(
        { body: tokenReply },
        { body: tradableProducts },
        { body: { ...fundNav, aum, sharesOutstanding: 10_000_000 } }
      );
      const [snapshot] = await client.listStrategies(dataspanCtx);
      assert.equal(snapshot?.riskMetadata?.tvlUsd, tvlUsd);
    });
  }

  it("keeps an issuer-reported zero as zero", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T00:00:00Z") });
    stubConnectFetch(
      { body: tokenReply },
      { body: tradableProducts },
      { body: { ...fundNav, aum: 0, sharesOutstanding: 0 } }
    );
    const [snapshot] = await client.listStrategies(dataspanCtx);
    assert.equal(snapshot?.riskMetadata?.tvlUsd, 0);
  });

  it("does not reach DataSpan without a tradable fund", async () => {
    const fetchMock = stubConnectFetch({ body: tokenReply }, { body: { products: [] } });
    assert.deepEqual(await client.listStrategies(dataspanCtx), []);
    assert.equal(fetchMock.mock.callCount(), 2);
  });

  for (const [label, body] of [
    ["missing NAV", { ...fundNav, nav: undefined }],
    ["ticker mismatch", { ...fundNav, ticker: "SPXUX" }],
    ["invalid calendar date", { ...fundNav, dt: "2026-12-33" }],
    ["stale date", { ...fundNav, dt: "2026-12-03" }],
    ["future date", { ...fundNav, dt: "2026-12-12" }],
    ["missing AUM", { ...fundNav, aum: null }],
    ["unsupported AUM scale", { ...fundNav, aum: fundNav.sharesOutstanding }],
    ["AUM above tolerance", { ...fundNav, aum: 10_001.000001, sharesOutstanding: 10_000_000 }],
    ["negative AUM", { ...fundNav, aum: -1 }],
    ["zero AUM with nonzero shares", { ...fundNav, aum: 0 }],
    [
      "underflowed implied AUM",
      { ...fundNav, aum: 0, nav: Number.MIN_VALUE, sharesOutstanding: 0.1 },
    ],
    ["out-of-range USD AUM", { ...fundNav, aum: 1e13, sharesOutstanding: 1e9, nav: 1e7 }],
    [
      "unsupported decimal precision",
      { ...fundNav, nav: Number.MAX_SAFE_INTEGER, sharesOutstanding: 1e-50 },
    ],
  ] as const) {
    it(`refuses DataSpan ${label} without replacing the snapshot`, async () => {
      mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T00:00:00Z") });
      stubConnectFetch({ body: tokenReply }, { body: tradableProducts }, { body });
      await assert.rejects(client.listStrategies(dataspanCtx), earnError("PROVIDER_UNAVAILABLE"));
    });
  }

  it("rejects an unavailable DataSpan feed without exposing its response", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: tradableProducts },
      { status: 403, body: { error: "private response" } }
    );
    await assert.rejects(
      client.listStrategies(dataspanCtx),
      earnError("PROVIDER_UNAVAILABLE", /^WisdomTree DataSpan NAV request failed$/)
    );
  });

  it("skips a fund the organization cannot trade — absent OR can_trade unstated", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { products: [{ exchange_code: WTGXX.exchangeCode }] } }
    );
    assert.deepEqual(await client.listStrategies(productionCtx), []);

    resetWisdomTreeTokenCache();
    mock.restoreAll();
    stubConnectFetch({ body: tokenReply }, { body: { products: [] } });
    assert.deepEqual(await client.listStrategies(productionCtx), []);
  });

  it("throws PROVIDER_UNAVAILABLE on a products response with no products array", async () => {
    stubConnectFetch({ body: tokenReply }, { body: {} });
    await assert.rejects(
      client.listStrategies(productionCtx),
      earnError("PROVIDER_UNAVAILABLE", /no products array/)
    );
  });

  it("classifies malformed product entries as PROVIDER_UNAVAILABLE", async () => {
    stubConnectFetch({ body: tokenReply }, { body: { products: [null] } });
    await assert.rejects(
      client.listStrategies(productionCtx),
      earnError("PROVIDER_UNAVAILABLE", /malformed product entry/)
    );
  });

  it("throws PROVIDER_UNAVAILABLE when the token endpoint returns no access_token", async () => {
    stubConnectFetch({ body: { token_type: "Bearer" } });
    await assert.rejects(
      client.listStrategies(productionCtx),
      earnError("PROVIDER_UNAVAILABLE", /no access_token/)
    );
  });

  it("surfaces the provider's own message on a refused token exchange", async () => {
    stubConnectFetch({ status: 401, body: { error: "invalid_grant" } });
    await assert.rejects(
      client.listStrategies(productionCtx),
      earnError("BAD_REQUEST", /invalid_grant/)
    );
  });

  it("caches the bearer token across calls in one environment", async () => {
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: { products: [{ exchange_code: WTGXX.exchangeCode, can_trade: true }] } }
    );
    await client.listStrategies(productionCtx);
    await client.listStrategies(productionCtx);
    // 1 token call + 2 product reads: the second pass reuses the cached token.
    assert.equal(fetchMock.mock.callCount(), 3);
    assert.match(requestUrl(fetchMock, 2), /\/api\/orders\/products$/);
  });

  it("does not reuse a bearer token after any credential field rotates", async () => {
    const rotatedCtx: EarnRuntimeContext = {
      ...productionCtx,
      env: {
        WISDOMTREE_API_KEY: JSON.stringify({
          ...JSON.parse(credential),
          clientSecret: "rotated-client-secret",
        }),
      },
    };
    const fetchMock = stubConnectFetch(
      { body: { access_token: "first-token", expires_in: 600 } },
      { body: { products: [] } },
      { body: { access_token: "rotated-token", expires_in: 600 } },
      { body: { products: [] } }
    );

    await client.listStrategies(productionCtx);
    await client.listStrategies(rotatedCtx);

    assert.equal(fetchMock.mock.callCount(), 4);
    assert.match(requestUrl(fetchMock, 2), /\/o\/token\/$/);
  });

  it("refreshes a rejected bearer token and retries the request once", async () => {
    const fetchMock = stubConnectFetch(
      { body: { access_token: "stale-token", expires_in: 600 } },
      { status: 401, body: { error: "invalid_token" } },
      { body: { access_token: "fresh-token", expires_in: 600 } },
      { body: { products: [] } }
    );

    await client.listStrategies(productionCtx);

    assert.equal(fetchMock.mock.callCount(), 4);
    assert.equal(
      new Headers(fetchMock.mock.calls[3].arguments[1]?.headers).get("authorization"),
      "Bearer fresh-token"
    );
  });
});

describe("checkDepositEligibility", () => {
  const owner = "OwnerWa11etAddre55555555555555555555555555555";
  const approvedWallet = {
    public_key: owner,
    status: "approved",
    is_frozen: false,
    frozen_tokens: [],
  };
  const frozenFund = {
    ticker: WTGXX.exchangeCode,
    contract_address: WTGXX.mint,
    chain_id: null,
  };
  const nonEnumeratingReason =
    "This wallet is currently ineligible to receive shares of this fund.";

  const walletsReply = (records: unknown) => ({
    body: { data: { Solana: records } },
  });
  const productsReply = (records: unknown) => ({
    body: { products: records },
  });

  const assertGenericIneligible = (verdict: { eligible: boolean; reason?: string }) => {
    assert.deepEqual(verdict, {
      eligible: false,
      reason: nonEnumeratingReason,
    });
  };

  it("approves only an approved wallet and tradable registry fund in one Connect context", async () => {
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assert.deepEqual(verdict, { eligible: true });

    // One grant and one `/me` lookup establish the direct/omnibus credential
    // context. Both admission reads reuse its bearer token; there is no guessed
    // moderator child organization.
    assert.equal(fetchMock.mock.callCount(), 4);
    assert.match(requestUrl(fetchMock, 0), /\/o\/token\/$/);
    assert.match(requestUrl(fetchMock, 1), /\/api\/organizations\/me$/);
    assert.match(requestUrl(fetchMock, 2), /\/api\/organizations\/org-guid\/wallets$/);
    assert.match(requestUrl(fetchMock, 3), /\/api\/orders\/products$/);
    for (const call of [1, 2, 3]) {
      const init = fetchMock.mock.calls[call].arguments[1];
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer bearer-token");
    }
  });

  it("checks all frozen tokens for the selected wallet, fund and network", async () => {
    const unrelated = [
      { ticker: "USDC", contract_address: MAINNET_USDC, chain_id: null },
      {
        ...frozenFund,
        contract_address: "0x1111111111111111111111111111111111111111",
        chain_id: 1,
      },
    ];
    const otherWallet = {
      ...approvedWallet,
      public_key: "SomeOtherWallet",
      is_frozen: true,
      frozen_tokens: [frozenFund],
    };
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([
        otherWallet,
        { public_key: "PendingWallet", status: "Pending", frozen_tokens: null },
        { ...approvedWallet, is_frozen: true, frozen_tokens: unrelated },
      ]),
      { body: tradableProducts },
      walletsReply([
        { ...approvedWallet, is_frozen: true, frozen_tokens: [...unrelated, frozenFund] },
      ]),
      { body: tradableProducts }
    );
    const input = { providerReference: WTGXX.mint, owner };
    assert.deepEqual(await client.checkDepositEligibility(productionCtx, input), {
      eligible: true,
    });
    assert.deepEqual(await client.checkDepositEligibility(productionCtx, input), {
      eligible: false,
      reason: nonEnumeratingReason,
      restriction: "fund_frozen",
    });
    assert.equal(fetchMock.mock.callCount(), 6);
  });

  it("does not report a fund freeze when trading approval is missing", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([{ ...approvedWallet, is_frozen: true, frozen_tokens: [frozenFund] }]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: false }])
    );
    assertGenericIneligible(
      await client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner })
    );
  });

  it("never picks a clean record over another freeze for the same Solana wallet", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([
        approvedWallet,
        { ...approvedWallet, is_frozen: true, frozen_tokens: [frozenFund] },
      ]),
      { body: tradableProducts }
    );
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE")
    );
  });

  for (const [label, fields] of [
    ["absent freeze data", {}],
    ["missing freeze flag", { frozen_tokens: [] }],
    ["missing token list", { is_frozen: false }],
    ["non-boolean flag", { is_frozen: "false", frozen_tokens: [] }],
    ["invalid token list", { is_frozen: true, frozen_tokens: {} }],
    ["unidentified freeze", { is_frozen: true, frozen_tokens: [] }],
    ["contradictory flag", { is_frozen: false, frozen_tokens: [frozenFund] }],
    ["incomplete token", { is_frozen: true, frozen_tokens: [{ ticker: WTGXX.exchangeCode }] }],
    ["empty mint", { is_frozen: true, frozen_tokens: [{ ...frozenFund, contract_address: " " }] }],
    [
      "malformed fund mint",
      { is_frozen: true, frozen_tokens: [{ ...frozenFund, contract_address: "garbage" }] },
    ],
    [
      "conflicting fund mint",
      { is_frozen: true, frozen_tokens: [{ ...frozenFund, contract_address: MAINNET_USDC }] },
    ],
    ["conflicting ticker", { is_frozen: true, frozen_tokens: [{ ...frozenFund, ticker: "USDC" }] }],
    ["conflicting network", { is_frozen: true, frozen_tokens: [{ ...frozenFund, chain_id: 1 }] }],
    ["invalid network", { is_frozen: true, frozen_tokens: [{ ...frozenFund, chain_id: "1" }] }],
  ] as const) {
    it(`reports ${label} on an approved wallet as unavailable`, async () => {
      stubConnectFetch(
        { body: tokenReply },
        { body: { guid: "org-guid" } },
        walletsReply([{ public_key: owner, status: "Approved", ...fields }]),
        { body: tradableProducts }
      );
      await assert.rejects(
        client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
        earnError("PROVIDER_UNAVAILABLE", /^Earn provider is temporarily unavailable$/)
      );
    });
  }

  it("reads the organization once per bearer token", async () => {
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }]),
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const input = { providerReference: WTGXX.mint, owner };
    assert.deepEqual(await client.checkDepositEligibility(productionCtx, input), {
      eligible: true,
    });
    assert.deepEqual(await client.checkDepositEligibility(productionCtx, input), {
      eligible: true,
    });

    // Wallet status and products stay live; the GUID rides the cached token.
    assert.equal(fetchMock.mock.callCount(), 6);
    assert.match(requestUrl(fetchMock, 4), /\/api\/organizations\/org-guid\/wallets$/);
    assert.match(requestUrl(fetchMock, 5), /\/api\/orders\/products$/);
  });

  it("re-reads the organization when its bearer token is replaced", async () => {
    const fetchMock = stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }]),
      { body: tokenReply },
      { body: { guid: "org-guid-2" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const input = { providerReference: WTGXX.mint, owner };
    await client.checkDepositEligibility(productionCtx, input);
    const expired = Date.now() + 600_000;
    mock.method(Date, "now", () => expired);
    await client.checkDepositEligibility(productionCtx, input);

    assert.equal(fetchMock.mock.callCount(), 8);
    assert.match(requestUrl(fetchMock, 4), /\/o\/token\/$/);
    assert.match(requestUrl(fetchMock, 5), /\/api\/organizations\/me$/);
    assert.match(requestUrl(fetchMock, 6), /\/api\/organizations\/org-guid-2\/wallets$/);
  });

  it("uses the generic reason for an unregistered wallet", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([{ ...approvedWallet, public_key: "SomeOtherWallet" }]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assertGenericIneligible(verdict);
  });

  it("uses the same generic reason for a pending wallet", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([{ public_key: owner, status: "pending" }]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assertGenericIneligible(verdict);
  });

  it("uses the same generic reason when the product is present but unavailable", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: false }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assertGenericIneligible(verdict);
  });

  it("uses the same generic reason when the organization is not entitled to the product", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: "SOME_OTHER_FUND", can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assertGenericIneligible(verdict);
  });

  it("rejects an unknown provider reference generically before any network call", async () => {
    const fetchMock = stubConnectFetch({ body: {} });
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: "UnknownWisdomTreeFund111111111111111111111111",
      owner,
    });
    assertGenericIneligible(verdict);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("fails closed generically when the wallets response has no Solana lane", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      { body: { data: { Ethereum: [{ public_key: owner, status: "approved" }] } } },
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assertGenericIneligible(verdict);
  });

  it("accepts the organisation_guid spelling and throws when every guid field is absent", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { organisation_guid: "org-guid" } },
      walletsReply([approvedWallet]),
      productsReply([{ exchange_code: WTGXX.exchangeCode, can_trade: true }])
    );
    const verdict = await client.checkDepositEligibility(productionCtx, {
      providerReference: WTGXX.mint,
      owner,
    });
    assert.equal(verdict.eligible, true);

    resetWisdomTreeTokenCache();
    mock.restoreAll();
    stubConnectFetch({ body: tokenReply }, { body: { name: "Org with no guid" } });
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE", /no guid/)
    );
  });

  it("throws PROVIDER_UNAVAILABLE on a wallets response with no data map", async () => {
    stubConnectFetch({ body: tokenReply }, { body: { guid: "org-guid" } }, { body: {} });
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE", /no data map/)
    );
  });

  it("throws PROVIDER_UNAVAILABLE on a malformed Solana wallets lane", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      { body: { data: { Solana: { public_key: owner, status: "approved" } } } }
    );
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE", /malformed Solana wallets lane/)
    );
  });

  it("classifies malformed wallet entries as PROVIDER_UNAVAILABLE", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([{ ...approvedWallet, public_key: 42 }])
    );
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE", /invalid public_key/)
    );
  });

  it("throws PROVIDER_UNAVAILABLE on a malformed products response", async () => {
    stubConnectFetch(
      { body: tokenReply },
      { body: { guid: "org-guid" } },
      walletsReply([approvedWallet]),
      { body: { products: "not-an-array" } }
    );
    await assert.rejects(
      client.checkDepositEligibility(productionCtx, { providerReference: WTGXX.mint, owner }),
      earnError("PROVIDER_UNAVAILABLE", /no products array/)
    );
  });
});

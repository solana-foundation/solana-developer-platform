import type { EarnCorePosition, EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import type { Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { describe, expect, it, vi } from "vitest";
import { createEarnClient, type EarnApiError } from "./earn-client";

function operation(): Operation {
  return {
    id: "operation/with space",
    kind: "earn.deposit",
    status: "prepared",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "10" },
    },
    actionId: "action-1",
    version: 1,
    nextAction: { type: "submit" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-18T12:00:00.000Z",
    updatedAt: "2026-11-18T12:00:00.000Z",
  };
}

function strategy(): EarnCoreStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    ...UNPUBLISHED_EARN_STRATEGY_FACTS,
    requiresKyc: false,
    id: "strategy",
    provider: "kamino",
    providerReference: "vault",
    name: "Indexed strategy",
    sourceKind: "defi",
    depositMints: ["usdc"],
    apyType: "variable",
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-18T12:00:00.000Z",
    updatedAt: "2026-11-18T12:00:00.000Z",
    rate: {
      value: null,
      measure: "apy",
      basis: "provider_reported",
      observedAt: null,
      source: { provider: "kamino", providerReference: "vault" },
    },
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
  };
}

describe("Earn core client", () => {
  it("retains required participation fields, including explicit false and unknown", async () => {
    const row = strategy();
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    const result = await client.discovery();
    expect(result.strategies[0]).toMatchObject({
      requiresKyc: false,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: row.termsUrl,
    });
  });

  it("rejects discovery without required participation metadata", async () => {
    const row = { ...strategy(), requiresKyc: undefined };
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    await expect(client.discovery()).rejects.toThrow();
  });

  it("fills a strategy's figures from the stored metadata of an API that doesn't name them", async () => {
    const row = {
      ...strategy(),
      provider: "veda",
      tvlUsd: undefined,
      curator: undefined,
      managementFeeBps: undefined,
      performanceFeeBps: undefined,
      riskMetadata: {
        tvlUsd: 31_000_000,
        curator: "jupiter",
        platformFeeBps: 0,
        performanceFeeBps: 500,
      },
    };
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    const result = await client.discovery();
    expect(result.strategies[0]).toMatchObject({
      tvlUsd: "31000000",
      curator: "jupiter",
      managementFeeBps: 0,
      performanceFeeBps: 500,
    });
  });

  it.each([{ riskMetadata: { tvlUsd: 1, curator: "ondo", managementFeeBps: 1 } }, {}])(
    "reads the named figures as sent, nulls included, beside %o",
    async (stored) => {
      const named = {
        tvlUsd: "31000000",
        curator: null,
        managementFeeBps: null,
        performanceFeeBps: 500,
      };
      const client = createEarnClient(async () =>
        Response.json({
          data: {
            strategies: [{ ...strategy(), ...named, ...stored }],
            total: 1,
            page: 1,
            pageSize: 100,
          },
        })
      );
      const result = await client.discovery();
      expect(result.strategies[0]).toMatchObject(named);
    }
  );

  it("accepts a pre-gate API response whose capabilities omit the eligibility field", async () => {
    // An API-only rollback predates the deposit-eligibility capability: absence
    // reads as ungated, and the rest of the row still validates.
    const row = {
      ...strategy(),
      capabilities: { deposit: true, withdraw: true },
    };
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    const result = await client.discovery();
    expect(result.strategies[0].capabilities.depositEligibilityOnboarding).toBeUndefined();
  });

  it("carries the issuer's onboarding destination through the boundary", async () => {
    const onboarding = {
      label: "WisdomTree Connect",
      url: "https://www.wisdomtreeconnect.com",
    };
    const row = {
      ...strategy(),
      capabilities: {
        deposit: true,
        withdraw: true,
        depositEligibilityOnboarding: onboarding,
      },
    };
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    const result = await client.discovery();
    expect(result.strategies[0].capabilities.depositEligibilityOnboarding).toEqual(onboarding);
  });

  it("preserves a fund freeze on the selected wallet's eligibility response", async () => {
    const data = { eligible: false, restriction: "fund_frozen" };
    const client = createEarnClient(async () => Response.json({ data }));
    await expect(
      client.depositEligibility({ strategyId: "strategy", walletId: "wallet" })
    ).resolves.toEqual(data);
  });

  it("rejects approval paired with a fund freeze", async () => {
    const data = { eligible: true, restriction: "fund_frozen" };
    const client = createEarnClient(async () => Response.json({ data }));
    await expect(
      client.depositEligibility({ strategyId: "strategy", walletId: "wallet" })
    ).rejects.toThrow();
  });

  it.each(["http://issuer.example/onboarding", "javascript:alert(1)"])(
    "rejects unsafe onboarding URL %s",
    async (url) => {
      const row = {
        ...strategy(),
        capabilities: {
          ...strategy().capabilities,
          depositEligibilityOnboarding: { label: "Issuer", url },
        },
      };
      const client = createEarnClient(async () =>
        Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
      );
      await expect(client.discovery()).rejects.toThrow();
    }
  );

  it("rejects unsafe terms links at the dashboard response boundary", async () => {
    const row = { ...strategy(), termsUrl: "javascript:alert(1)" };
    const client = createEarnClient(async () =>
      Response.json({ data: { strategies: [row], total: 1, page: 1, pageSize: 100 } })
    );
    await expect(client.discovery()).rejects.toThrow();
  });
  it("reads a single position with the same source and unknown-value contract as the list", async () => {
    const position: EarnCorePosition = {
      id: "discovered/owner position",
      provider: "kamino",
      providerReference: "strategy",
      label: "Existing holding",
      tokenMint: "usdc",
      shareMint: "shares",
      source: { ownerAddress: "owner" },
      createdAt: null,
      closedAt: null,
      costBasisKnown: false,
      costBasis: null,
      earned: null,
      feeSponsored: false,
    };
    const transport = vi.fn(async (_path: string, _init?: RequestInit) =>
      Response.json({ data: position })
    );
    const controller = new AbortController();
    const result = await createEarnClient(transport).position(
      position.id,
      { afterMovementIds: "movement-a,movement-b" },
      controller.signal
    );
    expect(result).toEqual(position);
    expect(result.tokenValue).toBeUndefined();
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/v1/earn/positions/discovered%2Fowner%20position?afterMovementIds=movement-a%2Cmovement-b",
      { signal: controller.signal }
    );
  });

  it("rejects malformed position detail instead of exposing a zero balance", async () => {
    const client = createEarnClient(async () => Response.json({ data: { id: "position" } }));
    await expect(client.position("position")).rejects.toThrow();
  });

  it("reads customer totals for the days asked, and all time without them", async () => {
    const fee = { actual: "0.000005", quoted: "0" };
    const totals = {
      totalsByToken: [{ tokenMint: "usdc", deposits: "10.5", withdrawals: "0" }],
      networkFees: { wallet: fee, partner: fee, sponsored: fee },
      coverage: {
        unknownAmountCount: 0,
        quotedFeeCount: 0,
        unknownFeeCount: 1,
        undatedFeeCount: 0,
      },
    };
    const transport = vi.fn(async (_path: string, _init?: RequestInit) =>
      Response.json({ data: totals })
    );
    const client = createEarnClient(transport);
    await expect(client.customerTotals({ from: "2026-12-01", to: "2026-12-22" })).resolves.toEqual(
      totals
    );
    await client.customerTotals({});
    expect(transport.mock.calls.map(([path]) => path)).toEqual([
      "/v1/earn/customer-totals?from=2026-12-01&to=2026-12-22",
      "/v1/earn/customer-totals",
    ]);
  });

  it("rejects customer totals that leave out their gaps instead of showing none", async () => {
    const client = createEarnClient(async () => Response.json({ data: { totalsByToken: [] } }));
    await expect(client.customerTotals({})).rejects.toThrow();
  });

  it("prepares an owner-signed deposit without submitting or adding credentials", async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(Response.json({ data: { operation: operation() } }));
    const client = createEarnClient(transport);
    const intent = {
      strategyId: "strategy",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "10" },
      feePayer: "partner",
    };
    await expect(client.deposit(intent, "stable-prepare-key")).resolves.toMatchObject({
      status: "prepared",
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [path, init] = transport.mock.calls[0] ?? [];
    expect(path).toBe("/v1/earn/deposit");
    expect(JSON.parse(String(init.body))).toEqual(intent);
    expect(new Headers(init.headers).get("sdp-operation-features")).toBe(
      "payout-terms, payout-movement, withdrawal-cancellation"
    );
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("stable-prepare-key");
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
  });

  it("submits the exact advertised version and preserves signed bytes on retry", async () => {
    const transport = vi.fn(async (_path: string, _init?: RequestInit) =>
      Response.json({ data: { operation: operation() } })
    );
    const client = createEarnClient(transport);
    const action = { actionId: "action-1", version: 1, signedTransaction: "c2lnbmVk" };
    await client.submit("operation/with space", action, "stable-submit-key");
    await client.submit("operation/with space", action, "stable-submit-key");
    expect(transport.mock.calls[0]?.[0]).toBe("/v1/operations/operation%2Fwith%20space/submit");
    const headers = new Headers(transport.mock.calls[0]?.[1]?.headers);
    expect(headers.get("sdp-operation-features")).toBe(
      "payout-terms, payout-movement, withdrawal-cancellation"
    );
    expect(headers.get("Idempotency-Key")).toBe("stable-submit-key");
    expect(transport.mock.calls[0]?.[1]).toEqual(transport.mock.calls[1]?.[1]);
  });

  it("reads inline quotes without opting in and requests custody deadlines only on reads", async () => {
    const intent = { positionId: "position", amount: { kind: "all" } } as const;
    const row = operation();
    row.kind = "earn.withdraw";
    row.intent = { kind: "earn.withdraw", ...intent };
    row.terms.providerFee = { mint: "usdc", value: "0" };
    row.terms.minimumRemainingShares = { mint: "shares", value: "0.001869" };
    const transport = vi.fn(async (path: string, _init?: RequestInit) =>
      Response.json({
        data: path.startsWith("/v1/operations?")
          ? { operations: [row], nextCursor: null }
          : { operation: row },
      })
    );
    const client = createEarnClient(transport);
    const prepared = await client.withdraw(intent, "prepare-key");
    expect(prepared.terms).toEqual(row.terms);
    await client.refresh(row.id, { actionId: row.actionId, version: row.version }, "refresh-key");
    await client.cancel(row.id, "cancel-key");
    expect(await client.operation(row.id)).toEqual(row);
    expect((await client.operations({ limit: 1 })).operations).toEqual([row]);
    expect(
      transport.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("sdp-operation-features")
      )
    ).toEqual([
      "payout-terms, payout-movement, withdrawal-cancellation",
      "payout-terms, payout-movement, withdrawal-cancellation",
      "payout-terms, payout-movement, withdrawal-cancellation",
      "custody-deadline, payout-terms, payout-movement, request-amount",
      "custody-deadline, payout-terms, payout-movement, request-amount",
    ]);
  });

  it("reads a retired route choice on replay, by id and in a mixed active page", async () => {
    const intent = { positionId: "holding", amount: { kind: "all" } } as const;
    const choice = {
      ...operation(),
      id: "choice",
      kind: "earn.withdraw",
      intent: { kind: "earn.withdraw", ...intent },
      buildRef: { kind: "earn.withdrawal_options", id: "options" },
      nextAction: { type: "select_option" },
    };
    const client = createEarnClient(async (path) =>
      Response.json({
        data: path.startsWith("/v1/operations?")
          ? { operations: [choice, operation()], nextCursor: null }
          : { operation: choice },
      })
    );
    const expected = { ...choice, nextAction: { type: "refresh" } };
    expect(await client.withdraw(intent, "replay")).toEqual(expected);
    expect(await client.operation(choice.id)).toEqual(expected);
    expect((await client.operations({ status: "active" })).operations).toEqual([
      expected,
      operation(),
    ]);
  });

  it.each([{ type: "select_option", unexpected: true }, { type: "unknown" }])(
    "rejects malformed or unknown actions %j",
    async (nextAction) => {
      const row = { ...operation(), nextAction };
      const client = createEarnClient(async () => Response.json({ data: { operation: row } }));
      await expect(client.operation(row.id)).rejects.toThrow();
    }
  );

  it("reads legacy approvals when the API omits custody deadlines", async () => {
    const row = operation();
    row.status = "awaiting_signature";
    row.nextAction = {
      type: "sign_in_provider",
      provider: "Fireblocks",
      providerTransactionId: "approval",
      instructions: "Approve before 2026-11-19 12:00 UTC.",
      handoffUrl: null,
    };
    const client = createEarnClient(async (path) =>
      Response.json({
        data:
          path === "/v1/operations" ? { operations: [row], nextCursor: null } : { operation: row },
      })
    );
    expect(await client.operation(row.id)).toEqual(row);
    expect((await client.operations()).operations).toEqual([row]);
  });

  it("retains HTTP status and retry hints without treating failure as an empty feed", async () => {
    const client = createEarnClient(async () =>
      Response.json(
        { error: { code: "RATE_LIMITED", message: "Retry later" } },
        { status: 429, headers: { "Retry-After": "12" } }
      )
    );
    await expect(client.operations()).rejects.toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      message: "Retry later",
      retryAfterSeconds: 12,
    } satisfies Partial<EarnApiError>);
  });

  it("prepares a chosen route against the current action without submitting", async () => {
    const transport = vi.fn(async (_path: string, _init?: RequestInit) =>
      Response.json({ data: { operation: operation() } })
    );
    const client = createEarnClient(transport);
    await client.refresh(
      "operation/with space",
      { actionId: "action-1", version: 1, optionId: "delayed" },
      "persisted-choice-key"
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[0]).toBe("/v1/operations/operation%2Fwith%20space/refresh");
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual({
      actionId: "action-1",
      version: 1,
      optionId: "delayed",
    });
  });

  it("refuses malformed successful operations before exposing an action", async () => {
    const client = createEarnClient(async () =>
      Response.json({ data: { operation: { id: "only-id" } } })
    );
    await expect(client.operation("operation")).rejects.toThrow();
  });

  it("requires the caller to persist an idempotency key before mutation", async () => {
    const transport = vi.fn();
    await expect(createEarnClient(transport).cancel("operation", "")).rejects.toThrow(
      "idempotency key"
    );
    expect(transport).not.toHaveBeenCalled();
  });
});

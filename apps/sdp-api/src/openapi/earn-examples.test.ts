import { readFileSync } from "node:fs";
import { addDecimalAmounts, subtractDecimalAmounts } from "@sdp/payments/decimal";
import type {
  EarnCorePosition,
  EarnDiscoveryResponse,
  EarnPositionsResponse,
} from "@sdp/types/earn-core";
import {
  operationResponseSchema,
  operationsPageSchema,
  refreshOperationSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
import { type DeeplyAllowMatchers, describe, expect, it } from "vitest";
import { z } from "zod";
import { prepareEarnDepositSchema, prepareEarnWithdrawalSchema } from "@/routes/earn/core/schemas";
import { emptyOperationBodySchema } from "@/routes/operations/schemas";
import {
  earnCorePositionDetailSchema,
  earnDiscoveryResponseSchema,
  earnPositionsResponseSchema,
} from "./schemas/earn-core";
import {
  EARN_DISCOVERY_EXAMPLE,
  EARN_OWNER_ADDRESS_EXAMPLE,
  EARN_POSITION_DETAIL_EXAMPLE,
  EARN_POSITION_EXAMPLE,
  EARN_POSITIONS_EXAMPLE,
  EARN_STRATEGY_EXAMPLE,
} from "./schemas/earn-examples";
import { EARN_OPERATION_EXAMPLES } from "./schemas/earn-operation-examples";
import { createOpenApiDocument } from "./spec";

const meta = { requestId: "req_example", timestamp: "2026-11-06T18:00:00.000Z" };

describe("Earn core contract examples", () => {
  const document = createOpenApiDocument();

  it.each([
    ["/v1/earn/deposit", prepareEarnDepositSchema],
    ["/v1/earn/withdraw", prepareEarnWithdrawalSchema],
    ["/v1/operations/{operationId}/submit", submitOperationSchema],
    ["/v1/operations/{operationId}/refresh", refreshOperationSchema],
    ["/v1/operations/{operationId}/cancel", emptyOperationBodySchema],
  ] as const)("validates the actual OpenAPI request example for %s", (path, schema) => {
    const request = document.paths[path]?.post?.requestBody;
    if (request === undefined || "$ref" in request) throw new Error(`Missing request for ${path}`);
    const published = request.content["application/json"]?.schema;
    if (published === undefined || "$ref" in published || published.example === undefined)
      throw new Error(`Missing request example for ${path}`);
    expect(schema.safeParse(published.example)).toMatchObject({ success: true });
    if (path === "/v1/earn/withdraw") {
      expect(EARN_OPERATION_EXAMPLES.withdraw.intent).toMatchObject(
        prepareEarnWithdrawalSchema.parse(published.example)
      );
    }
  });

  it("keeps unknown observation times explicit in discovery", () => {
    const result = earnDiscoveryResponseSchema.parse({
      data: {
        strategies: [
          {
            ...EARN_STRATEGY_EXAMPLE,
            rate: {
              value: "0.045113",
              measure: "apy",
              basis: "provider_reported",
              observedAt: null,
              source: {
                provider: "kamino",
                providerReference: EARN_STRATEGY_EXAMPLE.providerReference,
              },
            },
            capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      },
      meta,
    });
    expect(result.data.strategies[0]?.rate.observedAt).toBeNull();
  });

  it("does not require fabricated balances or acquisition dates for discovered holdings", () => {
    const result = earnPositionsResponseSchema.parse({
      data: {
        positions: [
          {
            id: "discovered_position",
            source: { ownerAddress: "owner" },
            provider: "kamino",
            providerReference: EARN_STRATEGY_EXAMPLE.providerReference,
            label: "USDC strategy",
            tokenMint: EARN_STRATEGY_EXAMPLE.depositMints[0],
            shareMint: EARN_STRATEGY_EXAMPLE.shareMint,
            createdAt: null,
            closedAt: null,
            discovered: true,
            costBasisKnown: false,
            costBasis: null,
            earned: null,
            feeSponsored: false,
          },
        ],
        hasMore: false,
        nextCursor: null,
        coverage: "integrated_catalogue_positions",
        discovery: { strategyCount: 1, unavailableStrategyCount: 1 },
      },
      meta,
    });
    expect(result.data.positions[0]?.tokenValue).toBeUndefined();
    expect(result.data.positions[0]?.createdAt).toBeNull();
    expect(result.data.positions[0]).toMatchObject({ costBasis: null, earned: null });
  });

  it("prepares deposits by strategy and withdrawals by position using explicit token units", () => {
    expect(
      prepareEarnDepositSchema.safeParse({
        strategyId: "strategy",
        source: { walletId: "wallet" },
        amount: { mint: "mint", value: "25" },
        slippageBps: 50,
      }).success
    ).toBe(true);
    expect(
      prepareEarnWithdrawalSchema.safeParse({ positionId: "position", amount: { kind: "all" } })
        .success
    ).toBe(true);
    expect(
      prepareEarnDepositSchema.safeParse({
        strategyId: "strategy",
        source: { walletId: "wallet", ownerAddress: "owner" },
        amount: { mint: "mint", value: "25" },
      }).success
    ).toBe(false);
  });

  it.each([
    ["post", "/v1/earn/deposit", "202", operationResponseSchema, "sign_transaction"],
    ["post", "/v1/earn/withdraw", "202", operationResponseSchema, "sign_transaction"],
    ["post", "/v1/operations/{operationId}/submit", "202", operationResponseSchema, "wait"],
    ["post", "/v1/operations/{operationId}/refresh", "202", operationResponseSchema, "submit"],
    ["post", "/v1/operations/{operationId}/cancel", "200", operationResponseSchema, null],
    ["get", "/v1/operations/{operationId}", "200", operationResponseSchema, "wait"],
    ["get", "/v1/operations", "200", operationsPageSchema, undefined],
    ["get", "/v1/earn/discovery", "200", earnDiscoveryResponseSchema.shape.data, undefined],
    ["get", "/v1/earn/positions", "200", earnPositionsResponseSchema.shape.data, undefined],
    ["get", "/v1/earn/positions/{positionId}", "200", earnCorePositionDetailSchema, undefined],
  ] as const)(
    "publishes a valid response example for %s %s",
    (method, path, status, schema, nextAction) => {
      const response = document.paths[path]?.[method]?.responses?.[status];
      if (response === undefined || "$ref" in response)
        throw new Error(`Missing ${status} for ${path}`);
      const envelope = response.content?.["application/json"]?.schema;
      if (envelope === undefined || "$ref" in envelope)
        throw new Error(`Missing schema for ${path}`);
      const data = envelope.properties?.data;
      if (data === undefined || "$ref" in data || data.example === undefined)
        throw new Error(`Missing response example for ${path}`);
      const parsed = schema.parse(data.example);
      if (nextAction !== undefined && "operation" in parsed) {
        expect(parsed.operation.nextAction?.type ?? null).toBe(nextAction);
      }
    }
  );
});

describe("Earn position examples", () => {
  const document = createOpenApiDocument();
  const publishedExample = (path: string) => {
    const response = document.paths[path]?.get?.responses?.["200"];
    if (response === undefined || "$ref" in response) throw new Error(`Missing 200 for ${path}`);
    const envelope = response.content?.["application/json"]?.schema;
    if (envelope === undefined || "$ref" in envelope) throw new Error(`Missing schema for ${path}`);
    const data = envelope.properties?.data;
    if (data === undefined || "$ref" in data) throw new Error(`Missing data for ${path}`);
    return data.example;
  };

  it("publishes the curated examples instead of field-by-field samples", () => {
    expect(publishedExample("/v1/earn/positions")).toEqual(EARN_POSITIONS_EXAMPLE);
    expect(publishedExample("/v1/earn/positions/{positionId}")).toEqual(
      EARN_POSITION_DETAIL_EXAMPLE
    );
  });

  it("shows a discovery page whose counts match its rows", () => {
    expect(publishedExample("/v1/earn/discovery")).toEqual(EARN_DISCOVERY_EXAMPLE);
    const { strategies, total, page, pageSize }: EarnDiscoveryResponse = EARN_DISCOVERY_EXAMPLE;
    expect(strategies.length).toBeLessThanOrEqual(pageSize);
    if (page === 1 && total <= pageSize) expect(strategies.length).toBe(total);
    for (const strategy of strategies)
      expect(strategy.rate.value).toBe(strategy.currentApy ?? null);
  });

  it("links the expired queued withdrawal to the owner's Veda position", () => {
    const { operation } = operationResponseSchema.parse(
      publishedExample("/v1/operations/{operationId}")
    );
    const { intent, result, terms } = operation;
    if (
      intent.kind !== "earn.withdraw" ||
      result?.withdrawalRequest?.status !== "expired_cancelable"
    )
      throw new Error("The operation example needs an expired queued withdrawal");

    const positionsPath = "/v1/earn/positions";
    const { positions, summary } = earnPositionsResponseSchema.shape.data.parse(
      publishedExample(positionsPath)
    );
    expect(document.paths[positionsPath]?.get?.parameters).toContainEqual(
      expect.objectContaining({
        in: "query",
        name: "ownerAddress",
        example: EARN_OWNER_ADDRESS_EXAMPLE,
      })
    );
    expect(summary).toBeUndefined();
    for (const position of positions) {
      expect(position.source).toEqual({ ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE });
    }
    expect(intent.positionId).toBe(result.positionId);
    expect(positions).toContainEqual(
      expect.objectContaining({
        id: intent.positionId,
        provider: "veda",
        shareMint: terms.inputAmount?.mint,
        source: result.source,
      })
    );
  });

  it("only shows states the API can return", () => {
    const page: EarnPositionsResponse = EARN_POSITIONS_EXAMPLE;
    const detail: EarnCorePosition = EARN_POSITION_DETAIL_EXAMPLE;
    // The curated examples keep a non-negative cost basis, an unsigned input here.
    const expectedEarned = (value: string | undefined, costBasis: string | null) =>
      value === undefined || costBasis === null ? null : subtractDecimalAmounts(value, costBasis);
    expect(page.nextCursor === null).toBe(!page.hasMore);
    for (const position of [...page.positions, detail]) {
      if (position.closedAt !== null && position.createdAt !== null) {
        expect(Date.parse(position.closedAt)).toBeGreaterThanOrEqual(
          Date.parse(position.createdAt)
        );
      }
      if (!position.costBasisKnown) expect(position.costBasis).toBeNull();
      const value =
        position.tokenValue !== undefined && position.parIntermediate
          ? addDecimalAmounts(position.tokenValue, position.parIntermediate.tokenValue)
          : position.tokenValue;
      expect(position.earned).toBe(expectedEarned(value, position.costBasis));
    }
    const context = detail.balanceReadContext;
    if (context === undefined) throw new Error("The detail example needs a balance read context");
    expect(context.afterMovementIds).toContain(context.minimumSlotMovementId);
  });
});

describe("Earn guide examples", () => {
  // A trimmed response can omit fields but must agree with the API example
  // on every value it shows. Only the guide's placeholders hide values.
  const jsonField = z.json();

  type ExampleField = z.infer<typeof jsonField>;
  function matchPlaceholders(value: ExampleField): DeeplyAllowMatchers<ExampleField> {
    if (Array.isArray(value)) return value.map(matchPlaceholders);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, matchPlaceholders(field)] as const)
      );
    }
    return typeof value === "string" && /^(?:<[^>]+>|op_…|opa_…)$/.test(value)
      ? expect.any(String)
      : value;
  }

  const exampleSchema = z.record(z.string(), jsonField.transform(matchPlaceholders));
  const example = (page: string, title: string): z.output<typeof exampleSchema> => {
    const source = readFileSync(
      new URL(`../../../sdp-docs/content/docs/earn/${page}.mdx`, import.meta.url),
      "utf8"
    );
    const block = source.split(`\`\`\`json title="${title}"`)[1]?.split("```")[0];
    if (!block) throw new Error(`Missing ${title} in Earn ${page}`);
    const parsed: unknown = JSON.parse(block);
    return exampleSchema.parse(parsed);
  };

  it("uses the published strategy, position and deposit in the overview and quickstart", () => {
    expect(EARN_DISCOVERY_EXAMPLE.strategies[0]).toMatchObject(
      example("api-overview", "Strategy (trimmed)")
    );
    expect(EARN_POSITION_EXAMPLE).toMatchObject(example("api-overview", "Position (trimmed)"));
    expect(EARN_OPERATION_EXAMPLES.deposit).toMatchObject(
      example("api-overview", "Operation (trimmed)")
    );
    const response = createOpenApiDocument().paths["/v1/earn/deposit"]?.post?.responses?.["202"];
    const field = z.object({ example: z.json() });
    const envelope = z.object({ properties: z.object({ data: field, meta: field }) });
    const published = z
      .object({
        content: z.object({ "application/json": z.object({ schema: envelope }) }),
      })
      .parse(response).content["application/json"].schema.properties;
    expect({ data: published.data.example, meta: published.meta.example }).toMatchObject(
      example("quickstart", "202 response (trimmed)")
    );
  });

  it("quotes the available shares and direct exit of the requested Kamino position", () => {
    const { intent, terms } = EARN_OPERATION_EXAMPLES.withdraw;
    expect(intent).toMatchObject({ positionId: EARN_POSITION_EXAMPLE.id, amount: { kind: "all" } });
    expect(terms.inputAmount).toEqual({
      mint: EARN_POSITION_EXAMPLE.shareMint,
      value: EARN_POSITION_EXAMPLE.withdrawableShares,
    });
    expect(terms.options.map((option) => option.id)).toEqual(["direct"]);
  });

  it("shows the refreshed Veda quote with the selected queue first", () => {
    expect(EARN_OPERATION_EXAMPLES.refresh.terms).toMatchObject(
      example("withdrawals", "Withdrawal terms after refresh (trimmed)")
    );
  });
});

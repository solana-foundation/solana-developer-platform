/**
 * DvP trade routes.
 *
 * Registered on the INTERNAL document only, deliberately. The routes are real
 * and mounted, but the whole family is behind the release channel and the swap
 * program is deployed on devnet only (PRO-1798). Publishing them would expose
 * an unsupported public surface. Promoting the family is one line in
 * `registerPublicPaths` (the docs reference, Postman collection and AI files
 * follow the document), and it is a product-policy decision rather than a code
 * one.
 */

import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { errorResponseSchema } from "@/openapi/schemas/base";
import {
  createDvpTradeRequestSchema,
  dvpCloseRefusalErrorResponseSchema,
  dvpLegRefusalErrorResponseSchema,
  dvpTradeIdParamSchema,
  fundDvpTradeRequestSchema,
  listDvpTradesQuerySchema,
} from "@/openapi/schemas/dvp";
import { errorResponses, jsonContent, optionalIdempotencyHeaders } from "./helpers";
import {
  dvpCloseResponse,
  dvpLegActionResponse,
  dvpTradeResponse,
  listDvpInboundTradesResponse,
  listDvpTradesResponse,
} from "./responses";

const DVP_TAG = "DvP";

const tradeIdPathParams = z.object({ tradeId: dvpTradeIdParamSchema });

export function registerDvpPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "post",
    path: "/v1/dvp/trades",
    tags: [DVP_TAG],
    summary: "Create a DvP trade",
    operationId: "createDvpTrade",
    description:
      "Creates an on-chain proposal and returns the escrow addresses. Only the sponsor signs. Verify the terms before funding and reuse the same idempotency key on retries to avoid a second trade.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: optionalIdempotencyHeaders,
      body: { content: jsonContent(createDvpTradeRequestSchema) },
    },
    responses: {
      201: { description: "Trade created", content: jsonContent(dvpTradeResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/dvp/trades",
    tags: [DVP_TAG],
    summary: "List DvP trades",
    operationId: "listDvpTrades",
    description:
      "Lists project trades, newest first. Wallet scope, status and search filters apply before pagination.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: listDvpTradesQuerySchema,
    },
    responses: {
      200: { description: "Trades", content: jsonContent(listDvpTradesResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/dvp/trades/{tradeId}",
    tags: [DVP_TAG],
    summary: "Get a DvP trade",
    operationId: "getDvpTrade",
    description: "Returns one trade. A trade outside your wallet scope returns 404.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: tradeIdPathParams,
    },
    responses: {
      200: { description: "Trade", content: jsonContent(dvpTradeResponse) },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/dvp/trades/{tradeId}/fund",
    tags: [DVP_TAG],
    summary: "Fund your leg of a DvP trade",
    operationId: "fundDvpTrade",
    description:
      "Transfers the outstanding amount from your custody wallet to your escrow. The other party funds its escrow separately with `TransferChecked`. Reuse the same key on retries.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: optionalIdempotencyHeaders,
      params: tradeIdPathParams,
      body: { content: jsonContent(fundDvpTradeRequestSchema) },
    },
    responses: {
      200: { description: "Leg funded", content: jsonContent(dvpLegActionResponse) },
      ...errorResponses(dvpLegRefusalErrorResponseSchema, [400, 409]),
      ...errorResponses(errorResponseSchema, [401, 403, 404, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/dvp/trades/{tradeId}/reclaim",
    tags: [DVP_TAG],
    summary: "Reclaim your leg of a DvP trade",
    operationId: "reclaimDvpTrade",
    description:
      "Returns your escrow balance to your wallet before or after expiry. The trade stays open and can be funded again. Reuse the same key on retries.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: optionalIdempotencyHeaders,
      params: tradeIdPathParams,
      body: { content: jsonContent(fundDvpTradeRequestSchema) },
    },
    responses: {
      200: { description: "Leg reclaimed", content: jsonContent(dvpLegActionResponse) },
      ...errorResponses(dvpLegRefusalErrorResponseSchema, [400, 409]),
      ...errorResponses(errorResponseSchema, [401, 403, 404, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/dvp/trades/inbound",
    tags: [DVP_TAG],
    summary: "List trades waiting on you",
    operationId: "listInboundDvpTrades",
    description:
      "Lists trades proposed by other organizations that name a wallet you control. Only the on-chain terms are visible.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Trades naming one of your addresses",
        content: jsonContent(listDvpInboundTradesResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  for (const action of ["settle", "cancel"] as const) {
    registry.registerPath({
      method: "post",
      path: `/v1/dvp/trades/{tradeId}/${action}`,
      tags: [DVP_TAG],
      summary: action === "settle" ? "Settle a DvP trade" : "Cancel a DvP trade",
      operationId: action === "settle" ? "settleDvpTrade" : "cancelDvpTrade",
      description:
        action === "settle"
          ? "Exchanges both funded legs, refunds any surplus and closes the trade permanently. Only the project's settlement authority can settle. Reuse the same key on retries."
          : "Refunds each funded leg and closes the trade permanently, even if only one party funded it. Only the project's settlement authority can cancel. Reuse the same key on retries.",
      security: [{ apiKeyAuth: [] }],
      request: {
        headers: optionalIdempotencyHeaders,
        params: tradeIdPathParams,
      },
      responses: {
        200: {
          description: "The closing transaction was sent. Check the trade for confirmation.",
          content: jsonContent(dvpCloseResponse),
        },
        ...errorResponses(dvpCloseRefusalErrorResponseSchema, [400, 409]),
        ...errorResponses(errorResponseSchema, [401, 403, 404, 422, 500]),
      },
    });
  }
}

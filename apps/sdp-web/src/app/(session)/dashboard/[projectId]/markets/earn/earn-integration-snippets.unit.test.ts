import { runInNewContext } from "node:vm";
import catalog from "@sdp/api-catalog/playground-catalog";
import { buildSnippets, operationSnippetRequest } from "@sdp/api-catalog/snippets";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it, vi } from "vitest";
import { earnIntegrationSnippet } from "./earn-integration-snippets";

const BASE_URL = "https://api.example.test";
const STRATEGY = {
  id: "sample-strategy",
  depositMints: [WELL_KNOWN_TOKENS.USDC.mints.devnet.address],
};

async function runSnippet(operation: keyof typeof catalog.earnEmbed) {
  const fetch = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValue(Response.json({}));
  const code = earnIntegrationSnippet(operation, STRATEGY, `${BASE_URL}///`);
  await runInNewContext(`(async () => { ${code} })()`, {
    fetch,
    crypto: { randomUUID: () => "sample-key" },
    process: { env: { SDP_API_KEY: "server-key" } },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  const call = fetch.mock.calls[0];
  if (!call) throw new Error("Missing sample request");
  const [url, init] = call;
  const headers = new Headers(init.headers);
  expect(headers.get("Authorization")).toBe("Bearer server-key");
  return { code, url: new URL(url), init, headers };
}

describe("Earn Embed and docs requests", () => {
  it("prepares a deposit with the chosen strategy, its mint and the documented owner source", async () => {
    const { url, init, headers } = await runSnippet("prepare-earn-deposit");
    expect(url.href).toBe(`${BASE_URL}/v1/earn/deposit`);
    expect(init.method).toBe("POST");
    expect(headers.get("Idempotency-Key")).toBe("sample-key");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      ...catalog.earnEmbed["prepare-earn-deposit"].request.body,
      strategyId: STRATEGY.id,
      amount: {
        mint: STRATEGY.depositMints[0],
        value: catalog.earnEmbed["prepare-earn-deposit"].request.body.amount.value,
      },
    });
  });

  it("reads only the customer wallet's positions with the same request as the docs", async () => {
    const { code, url, init, headers } = await runSnippet("list-earn-core-positions");
    expect(url.pathname).toBe("/v1/earn/positions");
    const ownerAddress = catalog.earnEmbed["prepare-earn-deposit"].request.body.source.ownerAddress;
    expect([...url.searchParams]).toEqual([["ownerAddress", ownerAddress]]);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(headers.has("Idempotency-Key")).toBe(false);
    expect(code).toBe(
      buildSnippets(
        operationSnippetRequest(catalog.earnEmbed["list-earn-core-positions"], BASE_URL)
      ).ts
    );
  });

  it("prepares a full withdrawal by position ID using the same request as the docs", async () => {
    const { code, url, init, headers } = await runSnippet("prepare-earn-withdrawal");
    expect(url.href).toBe(`${BASE_URL}/v1/earn/withdraw`);
    expect(init.method).toBe("POST");
    expect(headers.get("Idempotency-Key")).toBe("sample-key");
    expect(JSON.parse(String(init.body))).toEqual({
      positionId: catalog.earnEmbed["prepare-earn-withdrawal"].request.body.positionId,
      amount: { kind: "all" },
    });
    expect(code).toBe(
      buildSnippets(operationSnippetRequest(catalog.earnEmbed["prepare-earn-withdrawal"], BASE_URL))
        .ts
    );
  });
});

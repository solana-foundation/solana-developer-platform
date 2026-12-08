import { earnEmbed } from "@sdp/api-catalog/playground-catalog";
import { buildTypeScriptSnippet, operationSnippetRequest } from "@sdp/api-catalog/snippets";
import type { EarnStrategy } from "@sdp/types/earn";
import { DEFAULT_SDP_API_URL } from "@sdp/types/site";

/** Copyable server requests use the same generator and OpenAPI examples as the guide. */
export function earnIntegrationSnippet(
  operation: keyof typeof earnEmbed,
  strategy: Pick<EarnStrategy, "id" | "depositMints">,
  apiBaseUrl = DEFAULT_SDP_API_URL
): string {
  const request = operationSnippetRequest(earnEmbed[operation], apiBaseUrl);
  if (operation === "prepare-earn-deposit") {
    const { body } = earnEmbed[operation].request;
    request.body = {
      ...body,
      strategyId: strategy.id,
      amount: { ...body.amount, mint: strategy.depositMints[0] ?? "<deposit-mint>" },
    };
  }
  return buildTypeScriptSnippet(request);
}

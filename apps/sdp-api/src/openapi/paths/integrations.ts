import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { errorResponseSchema } from "@/openapi/schemas/base";
import { errorResponses, jsonContent } from "./helpers";
import { integrationsResponse } from "./responses";

export function registerIntegrationPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/integrations",
    tags: ["Integrations"],
    summary: "List integrations",
    operationId: "listIntegrations",
    description:
      "Lists providers for your environment and shows which you can use. Check `modes` and `setup` for custody providers and `available` for other providers.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Integrations",
        content: jsonContent(integrationsResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });
}

import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { errorResponseSchema } from "@/openapi/schemas/base";
import { errorResponses, jsonContent } from "./helpers";
import { projectIntegrationsResponse } from "./responses";

export function registerIntegrationPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/integrations",
    tags: ["Integrations"],
    summary: "List integrations",
    operationId: "listIntegrations",
    description:
      "Lists the integrations the API key's environment can use and how each is set up. A provider is listed only when the environment can use it, decided by the same rule that admits its use, so an integration listed here is never refused for availability at its entry point.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Integrations",
        content: jsonContent(projectIntegrationsResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });
}

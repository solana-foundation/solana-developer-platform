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
      "Lists the providers this deployment publishes for your environment, whether you can use each one, and for custody providers whether you have set one up. Earn lists only the providers SDP offers. Availability is decided by the same rule that gates each provider's entry point, so a provider reported available is never refused for availability there, and one reported unavailable is refused with 403, or 503 when the deployment does not hold its credentials.",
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

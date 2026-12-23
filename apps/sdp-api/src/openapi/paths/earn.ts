import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { customerTotalsSchema } from "@sdp/types/earn-core";
import { z } from "zod";
import { errorResponseSchema, successResponseSchema } from "@/openapi/schemas/base";
import { updateCustomerReferenceSchema } from "@/routes/earn/customer-reference/schemas";
import { customerTotalsQuerySchema } from "@/routes/earn/customer-totals/schemas";
import { registerEarnCorePaths } from "./earn-core";
import { registerEarnDepositEligibilityPath } from "./earn-deposit-eligibility";
import { EARN_GROUPS } from "./earn-groups";
import { registerEarnOnboardingPaths } from "./earn-onboarding";
import { DOCS_GROUP, declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";

/** All Earn routes, including internal provider eligibility. */
export function registerEarnPaths(registry: OpenAPIRegistry) {
  registerEarnCorePaths(registry);
  registerEarnOnboardingPaths(registry);
  registerEarnDepositEligibilityPath(registry);
  registry.registerPath({
    method: "put",
    path: "/v1/earn/customer-reference",
    operationId: "updateEarnCustomerReference",
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.customers,
    summary: "Set a customer wallet reference",
    description:
      "Dashboard only. Requires earn.manage for this project. Sets the same permanent externalId as an ownerAddress deposit. If the wallet already has a reference, returns 409.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: declaredIdempotencyHeaders({ key: "accepted", serverErrors: "store" }),
      body: { required: true, content: jsonContent(updateCustomerReferenceSchema) },
    },
    responses: {
      200: {
        description: "Saved customer reference.",
        content: jsonContent(successResponseSchema(z.object({ reference: z.string() }))),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 413, 422, 500, 503], {
        404: "This project has no Earn customer with that wallet address.",
      }),
    },
  });
  registry.registerPath({
    method: "get",
    path: "/v1/earn/customer-totals",
    operationId: "getEarnCustomerTotals",
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.customers,
    summary: "Total customer flows and network fees for a period",
    description:
      "Requires a dashboard session with earn.read for this project. API keys get 403 before date validation. Totals customer deposits, withdrawals and network fees in SDP over whole UTC days. Omit both dates for all time.",
    security: [{ clerkBearerAuth: [] }],
    request: { query: customerTotalsQuerySchema },
    responses: {
      200: {
        description: "Totals for the period, with counts of what they leave out.",
        content: jsonContent(successResponseSchema(customerTotalsSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500, 503]),
    },
  });
}

/** Partner strategy actions use the same contract and release-channel gate. */
export function registerPublicEarnPaths(registry: OpenAPIRegistry) {
  registerEarnCorePaths(registry, true);
}

import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { customerTotalsSchema } from "@sdp/types/earn-core";
import { z } from "zod";
import { errorResponseSchema, successResponseSchema } from "@/openapi/schemas/base";
import { earnCustomersResponseSchema } from "@/openapi/schemas/earn-core";
import { updateCustomerReferenceSchema } from "@/routes/earn/customer-reference/schemas";
import { customerTotalsQuerySchema } from "@/routes/earn/customer-totals/schemas";
import { earnCustomersQuerySchema } from "@/routes/earn/customers/schemas";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import { registerEarnCorePaths } from "./earn-core";
import { registerEarnDepositEligibilityPath } from "./earn-deposit-eligibility";
import { earnErrorResponses } from "./earn-errors";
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
    summary: "Get customer totals for a period",
    description:
      "Dashboard only. Requires earn.read for this project. Totals the customer deposits, withdrawals and network fees SDP records over whole UTC days. Omit both dates for all time.",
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
  registry.registerPath({
    method: "get",
    path: "/v1/earn/customers",
    operationId: "listEarnCustomers",
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.customers,
    summary: "List customer wallets",
    description:
      "Dashboard only. Requires earn.read for this project. Pages the project's customer wallets, newest holding first, with each wallet's open holdings read live and its ledger history. Closed wallets and wallets with no open holding are read from SDP records only.",
    security: [{ clerkBearerAuth: [] }],
    request: { query: earnCustomersQuerySchema },
    responses: {
      200: {
        description: "One page of customer wallets.",
        content: jsonContent(earnCustomersResponseSchema),
      },
      ...earnErrorResponses([400, 401, 403, 429, 500, 503], "ownerAddress", EARN_QUOTAS.positions),
    },
  });
}

/** Partner strategy actions use the same contract and release-channel gate. */
export function registerPublicEarnPaths(registry: OpenAPIRegistry) {
  registerEarnCorePaths(registry, true);
}

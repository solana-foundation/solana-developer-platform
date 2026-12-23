import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { errorResponseSchema, orgIdParamSchema } from "@/openapi/schemas/base";
import {
  acceptTermsRequestSchema,
  createOrganizationRequestSchema,
  requestMainnetAccessRequestSchema,
  sendFeedbackRequestSchema,
  updateOrganizationRequestSchema,
} from "@/openapi/schemas/organizations";
import { errorResponses, jsonContent } from "./helpers";
import {
  createOrganizationResponse,
  mainnetAccessResponse,
  organizationResponse,
  organizationTermsResponse,
  sendFeedbackResponse,
} from "./responses";

export function registerOrganizationPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "post",
    path: "/v1/organizations",
    tags: ["Organizations"],
    summary: "Create organization",
    operationId: "createOrganization",
    description:
      "Creates an organization with Sandbox and Production projects and makes you an admin. Use a Clerk session without an active organization. Repeat the same name to resume or send `organizationId` to reopen an existing organization.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      body: { required: true, content: jsonContent(createOrganizationRequestSchema) },
    },
    responses: {
      201: {
        description: "Organization created",
        content: jsonContent(createOrganizationResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 404, 409, 429, 500], {
        404: "You no longer belong to the requested organization. Passing `organizationId` never creates another organization.",
        409: "For `organization_already_created`, check `details.organizationName` and `details.organizationId`. Reopening can't restore a membership an operator removed.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/organizations/{orgId}",
    tags: ["Organizations"],
    summary: "Get organization",
    operationId: "getOrganization",
    description: "Returns the current organization's details.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        orgId: orgIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Organization found",
        content: jsonContent(organizationResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/organizations/{orgId}",
    tags: ["Organizations"],
    summary: "Update organization",
    operationId: "updateOrganization",
    description: "Updates organization name or settings.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: z.object({
        orgId: orgIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(updateOrganizationRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Organization updated",
        content: jsonContent(organizationResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/organizations/{orgId}/mainnet-access",
    tags: ["Organizations"],
    summary: "Get mainnet access",
    operationId: "getMainnetAccess",
    description:
      "Returns the organization's mainnet status, jurisdiction and acceptance of terms. Any signed-in member can check whether this deployment accepts requests.",
    security: [{ clerkBearerAuth: [] }],
    request: { params: z.object({ orgId: orgIdParamSchema }) },
    responses: {
      200: { description: "Mainnet access", content: jsonContent(mainnetAccessResponse) },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/organizations/{orgId}/mainnet-access",
    tags: ["Organizations"],
    summary: "Request mainnet access",
    operationId: "requestMainnetAccess",
    description:
      "Requests mainnet access for operator review. A signed-in admin must declare the organization's jurisdiction and accept the current terms.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: z.object({ orgId: orgIdParamSchema }),
      body: { required: true, content: jsonContent(requestMainnetAccessRequestSchema) },
    },
    responses: {
      201: { description: "Request sent", content: jsonContent(mainnetAccessResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500, 503], {
        409: "Mainnet is enabled, a request already exists or the terms have changed.",
        503: "If email delivery failed, the request remains recorded. Use `/notify` to resend it.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/organizations/{orgId}/mainnet-access/notify",
    tags: ["Organizations"],
    summary: "Send a mainnet access request again",
    operationId: "notifyMainnetAccess",
    description:
      "Resends a recorded mainnet request if the original email failed. Only a signed-in admin can resend it.",
    security: [{ clerkBearerAuth: [] }],
    request: { params: z.object({ orgId: orgIdParamSchema }) },
    responses: {
      200: { description: "Request sent", content: jsonContent(mainnetAccessResponse) },
      ...errorResponses(errorResponseSchema, [401, 403, 409, 500, 503], {
        409: "No request is on file or the original email was already sent.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/organizations/{orgId}/terms-acceptance",
    tags: ["Organizations"],
    summary: "Accept the Terms of Use",
    operationId: "acceptTerms",
    description:
      "Records that a signed-in admin accepted the current SDP Terms of Use for the organization. Accepting the same version again changes nothing.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: z.object({ orgId: orgIdParamSchema }),
      body: { required: true, content: jsonContent(acceptTermsRequestSchema) },
    },
    responses: {
      200: { description: "Terms accepted", content: jsonContent(organizationTermsResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500], {
        409: "`termsVersion` isn't the current version. `details.currentTermsVersion` names it.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/organizations/{orgId}/feedback",
    tags: ["Organizations"],
    summary: "Send feedback",
    operationId: "sendFeedback",
    description:
      "Emails dashboard feedback to the SDP team without storing it. Replies go to the sender. Requires a signed-in admin or member with `feedback.execute`.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: z.object({ orgId: orgIdParamSchema }),
      body: { required: true, content: jsonContent(sendFeedbackRequestSchema) },
    },
    responses: {
      201: { description: "Feedback sent", content: jsonContent(sendFeedbackResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 429, 500, 503], {
        429: "Send at most 10 messages per minute per person and 30 per organization.",
        503: "Email is unavailable on this deployment.",
      }),
    },
  });
}

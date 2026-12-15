import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import {
  errorResponseSchema,
  invitationIdSchema,
  memberIdParamSchema,
} from "@/openapi/schemas/base";
import {
  alertEmailPreferencesRequestSchema,
  inviteMemberRequestSchema,
  listMembersQuerySchema,
  updateMemberRoleRequestSchema,
} from "@/openapi/schemas/organizations";
import { declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";
import {
  alertEmailPreferencesResponse,
  inviteMemberResponse,
  listMembersResponse,
  memberApiKeysResponse,
  memberRoleResponse,
} from "./responses";

// Matches each route's `idempotent()` step (ADR 0009); spec.test.ts checks.
const keyAcceptedStoredHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "store",
});
const keyAcceptedRerunHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "rerun",
});

export function registerMemberPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/members",
    tags: ["Members"],
    summary: "List organization members",
    operationId: "listMembers",
    description:
      "Lists members followed by pending invitations on the same pages. Seeing invitee emails requires `members.manage`. Only invitees receive acceptance links.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      query: listMembersQuerySchema,
    },
    responses: {
      200: {
        description: "Members list",
        content: jsonContent(listMembersResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/members/me",
    tags: ["Members"],
    summary: "Get current member",
    operationId: "getCurrentMember",
    description: "Returns your membership and the SDP role that determines your permissions.",
    security: [{ clerkBearerAuth: [] }],
    responses: {
      200: {
        description: "Current member",
        content: jsonContent(memberRoleResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/members/me/alert-emails",
    tags: ["Members"],
    summary: "Get alert email preferences",
    operationId: "getAlertEmailPreferences",
    description:
      "Lists the alert topics you've muted in this organization. Admins with an empty list receive all alerts.",
    security: [{ clerkBearerAuth: [] }],
    responses: {
      200: {
        description: "Alert email preferences",
        content: jsonContent(alertEmailPreferencesResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "put",
    path: "/v1/members/me/alert-emails",
    tags: ["Members"],
    summary: "Set alert email preferences",
    operationId: "setAlertEmailPreferences",
    description:
      "Replaces your list of muted alert topics. This also suppresses matching emails that are queued but haven't been sent.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(alertEmailPreferencesRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Alert email preferences",
        content: jsonContent(alertEmailPreferencesResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/members/invitations",
    tags: ["Members"],
    summary: "Invite member",
    operationId: "inviteMember",
    description:
      "Emails a seven-day invitation for the selected role. Each address can have one pending invitation per organization. You can invite it again after expiry or revocation.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: keyAcceptedStoredHeaders,
      body: {
        required: true,
        content: jsonContent(inviteMemberRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Invitation created",
        content: jsonContent(inviteMemberResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500], {
        400: "For `invitee_not_allowed`, check sign-up restrictions. The failed invitation doesn't block another attempt.",
        409: "An invitation is already pending for this address. No new email was sent.",
      }),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/members/invitations/{invitationId}",
    tags: ["Members"],
    summary: "Revoke invitation",
    operationId: "revokeInvitation",
    description:
      "Revokes a pending invitation in SDP and Clerk. Retry if the Clerk request fails. Accepted and expired invitations can't be revoked.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: keyAcceptedRerunHeaders,
      params: z.object({
        invitationId: invitationIdSchema,
      }),
    },
    responses: {
      204: {
        description: "Invitation revoked",
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/members/me",
    tags: ["Members"],
    summary: "Leave organization",
    operationId: "leaveOrganization",
    description:
      "Ends your membership, project access and pending invitations in this organization. An admin must ask another admin to remove them.",
    security: [{ clerkBearerAuth: [] }],
    responses: {
      204: {
        description: "Left the organization",
      },
      ...errorResponses(errorResponseSchema, [401, 403, 409, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/members/{memberId}",
    tags: ["Members"],
    summary: "Change member role",
    operationId: "updateMemberRole",
    description:
      "Changes another member's role on their next request. You can't change your own role or demote the last active admin.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: keyAcceptedStoredHeaders,
      params: z.object({
        memberId: memberIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(updateMemberRoleRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Member role",
        content: jsonContent(memberRoleResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/members/{memberId}/api-keys",
    tags: ["Members"],
    summary: "List a member's API keys",
    operationId: "listMemberApiKeys",
    description:
      "Lists active keys created by a member across projects, newest first. Rotated keys keep the original creator. You can review these keys even after removing the member.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: z.object({
        memberId: memberIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "The member's active API keys",
        content: jsonContent(memberApiKeysResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/members/{memberId}",
    tags: ["Members"],
    summary: "Remove member",
    operationId: "removeMember",
    description:
      "Removes another member, their project memberships and their pending invitations. Retry if the Clerk request fails. Their API keys keep working until revoked.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: keyAcceptedRerunHeaders,
      params: z.object({
        memberId: memberIdParamSchema,
      }),
    },
    responses: {
      204: {
        description: "Member removed",
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 409, 500], {
        409: "You can't remove yourself or the last active admin.",
      }),
    },
  });
}

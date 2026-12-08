/**
 * Organization Members Routes
 */

import { Hono } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { authorize, authorizeNone } from "@/middleware/authorize";
import { requireHumanSession } from "@/middleware/human-session";
import { idempotent } from "@/middleware/idempotency";
import { projectContextMiddleware } from "@/middleware/project-context";
import { publicRoute, requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import { alertEmailPreferences } from "@/routes/alert-email-preferences";
import type { Env } from "@/types/env";
import {
  authorizeOrganizationInvitation,
  authorizeOrganizationMember,
  getCurrentMember,
  inviteMember,
  leaveOrganization,
  listMemberApiKeys,
  listMembers,
  removeMember,
  revokeInvitation,
  updateMemberRole,
} from "./handlers";
import { inviteSchema, memberParamsSchema, updateMemberRoleSchema } from "./schemas";

export const members = new Hono<{ Bindings: Env }>();

// All routes require authentication by a signed-in person: an API key cannot
// list, invite, or remove members (HOO-2099).
members.use("*", unifiedAuthMiddleware());
members.use("*", requireHumanSession());

// Membership reads and leaving act on the organization, even when an existing
// member no longer has access to any project. Routes behind idempotent() keep
// project context because idempotency keys are scoped to a project.
members.get("/", requireAction("members.read"), listMembers);
members.get("/me", requireAction("members.read"), getCurrentMember);
// The caller's own alert email preferences, a child of their membership (routes/alert-email-preferences).
members.route("/me/alert-emails", alertEmailPreferences);
members.post(
  "/invitations",
  projectContextMiddleware(),
  requireAction("members.manage"),
  validateBody(inviteSchema),
  authorizeNone("invites into the caller's own organization; it names no existing resource"),
  idempotent({ key: "accepted", serverErrors: "store" }),
  inviteMember
);

// Declared before /:memberId so "invitations" and "me" are not read as member ids.
members.delete(
  "/invitations/:invitationId",
  projectContextMiddleware(),
  requireAction("members.manage"),
  authorize(authorizeOrganizationInvitation),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  revokeInvitation
);
members.delete(
  "/me",
  publicRoute(
    "signed-in members only: leaving acts on the caller's own membership, which any member may end"
  ),
  leaveOrganization
);
members.get(
  "/:memberId/api-keys",
  requireAction("members.manage"),
  validateParams(memberParamsSchema),
  listMemberApiKeys
);
members.patch(
  "/:memberId",
  projectContextMiddleware(),
  requireAction("members.manage"),
  validateBody(updateMemberRoleSchema),
  authorize(authorizeOrganizationMember),
  idempotent({ key: "accepted", serverErrors: "store" }),
  updateMemberRole
);
members.delete(
  "/:memberId",
  projectContextMiddleware(),
  requireAction("members.manage"),
  authorize(authorizeOrganizationMember),
  idempotent({ key: "accepted", serverErrors: "rerun" }),
  removeMember
);

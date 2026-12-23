/**
 * Organizations Routes
 */

import { Hono } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { clerkSignupSessionMiddleware } from "@/middleware/clerk-auth";
import { requireHumanSession } from "@/middleware/human-session";
import { publicRoute, requireAction } from "@/middleware/require-action";
import { validateBody } from "@/middleware/validate";
import { organizationFeedback } from "@/routes/organization-feedback";
import { organizationMainnetAccess } from "@/routes/organization-mainnet-access";
import { organizationTerms } from "@/routes/organization-terms";
import type { Env } from "@/types/env";
import { createOrganization } from "./create";
import { getOrganization, getOrganizationProviderAccess, updateOrganization } from "./handlers";
import { createOrganizationSchema, updateOrgSchema } from "./schemas";

export const organizations = new Hono<{ Bindings: Env }>();

// A new person has no organization, so the member middleware would refuse
// them; this is the one route a verified Clerk session with none may call.
organizations.post(
  "/",
  clerkSignupSessionMiddleware(),
  publicRoute(
    "signed-in people with no organization: creates the caller's own organization, one per person"
  ),
  validateBody(createOrganizationSchema),
  createOrganization
);

// Protected routes below require authentication
organizations.use("/:orgId/*", unifiedAuthMiddleware());

organizations.get("/:orgId", requireAction("organizations.read"), getOrganization);
organizations.get(
  "/:orgId/provider-availability",
  requireAction("organizations.read"),
  getOrganizationProviderAccess
);
// Organization administration (settings, including the IP allowlist) is for a
// signed-in person only, never an API key (HOO-2099).
organizations.patch(
  "/:orgId",
  requireHumanSession(),
  requireAction("organizations.manage"),
  validateBody(updateOrgSchema),
  updateOrganization
);

organizations.route("/:orgId/mainnet-access", organizationMainnetAccess);
organizations.route("/:orgId/terms-acceptance", organizationTerms);
organizations.route("/:orgId/feedback", organizationFeedback);

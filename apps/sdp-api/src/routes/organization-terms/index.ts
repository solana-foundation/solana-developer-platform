import { Hono } from "hono";
import { requireHumanSession } from "@/middleware/human-session";
import { requireAction } from "@/middleware/require-action";
import { validateBody } from "@/middleware/validate";
import type { Env } from "@/types/env";
import { acceptTerms } from "./handlers";
import { acceptTermsSchema } from "./schemas";

// Mounted under /organizations/:orgId/terms-acceptance; the parent router applies auth.
// Accepting binds the organization, so only a signed-in admin may, never an API key. Whether the
// organization still has to is on GET /members/me, which the dashboard reads on every page.
export const organizationTerms = new Hono<{ Bindings: Env }>();

organizationTerms.post(
  "/",
  requireHumanSession(),
  requireAction("organizations.manage"),
  validateBody(acceptTermsSchema),
  acceptTerms
);

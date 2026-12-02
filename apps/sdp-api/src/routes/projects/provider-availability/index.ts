import { Hono } from "hono";
import { requireAction } from "@/middleware/require-action";
import { projectMemberAccessMiddleware } from "@/routes/projects/project-access";
import type { Env } from "@/types/env";
import { getProjectProviderAvailabilityHandler } from "./handlers";

// Mounted under /projects/:projectId/provider-availability. Authentication and
// the signed-in-person gate are applied by the parent projects router; a
// session must be a member of the active project. API keys read the same
// availability through `GET /v1/integrations`.
export const projectProviderAvailability = new Hono<{ Bindings: Env }>();

projectProviderAvailability.use("*", projectMemberAccessMiddleware());
projectProviderAvailability.get(
  "/",
  requireAction("projects.read"),
  getProjectProviderAvailabilityHandler
);

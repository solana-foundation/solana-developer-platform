import type { Context, Next } from "hono";
import { getDb } from "@/db/client";
import { notFound } from "@/lib/errors";
import { requireHumanActor } from "@/middleware/human-session";
import { findMemberProject } from "@/middleware/project-context";
import type { Env } from "@/types/env";

type AppContext = Context<{ Bindings: Env }>;

/**
 * Admits a dashboard session to the project in the path only when the project
 * is active and the user is a member of it, the rule `projectContextMiddleware`
 * applies; anything else is a 404 so a non-member cannot probe which projects
 * exist. Mount it behind `requireHumanSession`.
 *
 * @returns Hono middleware that throws 404 for a session outside the project.
 */
export function projectMemberAccessMiddleware() {
  return async (c: AppContext, next: Next) => {
    const { organizationId, userId } = requireHumanActor(c);
    const { projectId } = c.req.param();
    const project = await findMemberProject(getDb(c.env), { organizationId, userId, projectId });
    if (!project) {
      throw notFound("Project");
    }
    await next();
  };
}

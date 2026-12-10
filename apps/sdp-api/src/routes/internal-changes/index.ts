import { Hono } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { requireHumanSession } from "@/middleware/human-session";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import type { Env } from "@/types/env";
import { streamProjectChanges } from "./handlers";

/**
 * The dashboard's change stream: one Server-Sent Events stream per open tab, carrying hints that
 * a row the project's pages show changed. Dashboard sessions only, and no part of the API.
 */
export const internalChanges = new Hono<{ Bindings: Env }>();

internalChanges.use("*", unifiedAuthMiddleware());
internalChanges.use("*", requireHumanSession());
internalChanges.use("*", projectContextMiddleware());

// Each hint kind is further filtered by the read action its rows need (see the handler).
internalChanges.get("/", requireAction("projects.read"), streamProjectChanges);

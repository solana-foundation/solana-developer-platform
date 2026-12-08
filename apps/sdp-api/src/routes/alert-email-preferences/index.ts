import { Hono } from "hono";
import { publicRoute } from "@/middleware/require-action";
import { validateBody } from "@/middleware/validate";
import type { Env } from "@/types/env";
import { getAlertEmailPreferences, setAlertEmailPreferences } from "./handlers";
import { alertEmailPreferencesSchema } from "./schemas";

// Mounted under /members/me/alert-emails. The parent members router applies authentication and
// requires a signed-in person. Only the caller reads or sets their own preferences, and a PUT
// replaces the whole list, so a repeat sets the same value and needs no Idempotency-Key.
export const alertEmailPreferences = new Hono<{ Bindings: Env }>();

alertEmailPreferences.get(
  "/",
  publicRoute("signed-in members only: reads the caller's own alert email preferences"),
  getAlertEmailPreferences
);
alertEmailPreferences.put(
  "/",
  publicRoute("signed-in members only: sets the caller's own alert email preferences"),
  validateBody(alertEmailPreferencesSchema),
  setAlertEmailPreferences
);

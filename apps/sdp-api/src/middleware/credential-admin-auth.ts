import type { Context, Next } from "hono";
import { forbidden } from "@/lib/errors";
import type { Env } from "@/types/env";
import { unifiedAuthMiddleware } from "./auth";

/**
 * Gate for custody credential administration: a signed-in person only, never
 * an API key. Each route behind it declares `wallets.configure`, which only an
 * organization administrator holds.
 *
 * @returns Hono middleware that authenticates the caller and refuses anything but a Clerk session.
 */
export function credentialAdminAuthMiddleware() {
  const authenticate = unifiedAuthMiddleware();

  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    await authenticate(c, async () => {
      if (!c.get("clerk")) {
        throw forbidden("Credential administration requires a signed-in user");
      }
      await next();
    });
  };
}

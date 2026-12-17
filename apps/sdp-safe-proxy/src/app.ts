import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { credentialRoutes } from "./credentials/routes";
import type { CredentialStore } from "./credentials/store";
import { forwardRoutes } from "./endpoints/forward";
import { internal, notFound, serviceUnavailable } from "./errors";
import { type AppEnv, logRequest } from "./middleware";
import type { ProviderCredentials } from "./provider-auth";

export interface AppDependencies {
  isReady: () => boolean;
  caller: MiddlewareHandler<AppEnv>;
  credentials: ProviderCredentials;
  credentialStore: CredentialStore;
  providerTimeoutMs: number;
  build: { revision: string; commit: string };
}

export function createApp(dependencies: AppDependencies): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/health/ready", (c) => {
    if (!dependencies.isReady()) return serviceUnavailable().getResponse();
    return c.json({
      status: "ok",
      revision: dependencies.build.revision,
      commit: dependencies.build.commit,
    });
  });

  app.use(requestId());
  app.use(logRequest);

  // Log refusals before authentication is available, without logging probes.
  app.use(async (_, next) => {
    if (!dependencies.isReady()) throw serviceUnavailable();
    await next();
  });

  app.route(
    "/credentials",
    credentialRoutes({ store: dependencies.credentialStore, caller: dependencies.caller })
  );

  app.route("/", forwardRoutes(dependencies));

  app.notFound((c) => {
    const error = notFound();
    c.get("requestLogEntry").error = error.message;
    return error.getResponse();
  });

  app.onError((error, c) => {
    c.get("requestLogEntry").error =
      error instanceof HTTPException ? error.message : error.constructor.name;
    return error instanceof HTTPException ? error.getResponse() : internal().getResponse();
  });

  return app;
}

import {
  type CredentialSecretVersionState,
  isCredentialSecretVersionReadable,
} from "@sdp/types/custody";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { SafeProxyCaller } from "@/endpoints/callers";
import type { SafeProxyProvider } from "@/endpoints/providers";
import { badRequest, conflict, forbidden, notFound } from "@/errors";
import { type AppEnv, bodyWithinLimit } from "@/middleware";
import { inReleaseChannel } from "@/utils";
import { fromStore } from "./failures";
import { generateFireblocksCsr } from "./fireblocks-csr";
import {
  type CredentialWrite,
  credentialWriteSchema,
  fireblocksApiKeySchema,
  storablePayload,
  storedFireblocksVersion,
} from "./payload";
import { credentialIdSchema, versionNumberSchema } from "./ref";
import type { CredentialStore, CredentialVersion } from "./store";

const jsonSchema = z.json();

const credentialParams = z.strictObject({ credentialId: credentialIdSchema });
const versionParams = z.strictObject({
  credentialId: credentialIdSchema,
  version: versionNumberSchema,
});

type Callers = readonly [SafeProxyCaller, ...SafeProxyCaller[]];

// The cron service lists and destroys versions when it retires secrets; everything else is the API's.
const VERSION_CHANGES = {
  disable: { state: "disabled", callers: ["api"] },
  destroy: { state: "destroyed", callers: ["api", "cron"] },
} as const satisfies Record<string, { state: CredentialSecretVersionState; callers: Callers }>;

function callers(allowed: Callers): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!allowed.includes(c.get("caller"))) throw forbidden("caller_not_allowed");
    await next();
  };
}

function params<Schema extends z.ZodType>(c: Context<AppEnv>, schema: Schema): z.infer<Schema> {
  const parsed = schema.safeParse(c.req.param());
  if (!parsed.success) throw notFound();
  return parsed.data;
}

function admitProvider(c: Context<AppEnv>, provider: SafeProxyProvider): void {
  c.get("line").provider = provider;
  if (!inReleaseChannel(provider, "byok")) throw forbidden("provider_not_in_release_channel");
}

async function jsonBody(c: Context<AppEnv>): Promise<z.infer<typeof jsonSchema>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw badRequest("invalid_request");
    throw error;
  }
  const parsed = jsonSchema.safeParse(body);
  if (!parsed.success) throw badRequest("invalid_request");
  return parsed.data;
}

/** The contract answers a version as its ref and state; the version number stays internal. */
function answered(version: CredentialVersion) {
  return { ref: version.ref, state: version.state };
}

async function credentialWrite(
  c: Context<AppEnv>
): Promise<{ write: CredentialWrite; payload: string }> {
  const parsed = credentialWriteSchema.safeParse(await jsonBody(c));
  if (!parsed.success) throw badRequest("invalid_request");
  const write = parsed.data;
  admitProvider(c, write.provider);
  const payload = storablePayload(write);
  if (payload === null) throw badRequest("credential_payload_invalid");
  return { write, payload };
}

/** Safe Proxy's own credential store endpoints. Payloads never appear in an answer or a log line. */
export function credentialRoutes(options: {
  store: CredentialStore;
  caller: MiddlewareHandler<AppEnv>;
}): Hono<AppEnv> {
  const { store } = options;
  const app = new Hono<AppEnv>();

  app.use(bodyWithinLimit, options.caller, async (c, next) => {
    c.get("line").caller = c.get("caller");
    await next();
  });

  app.post("/:credentialId", callers(["api"]), async (c) => {
    c.get("line").endpoint = "POST /credentials/{credentialId}";
    const { credentialId } = params(c, credentialParams);
    const { write, payload } = await credentialWrite(c);
    const ref = await fromStore("credentials", store.create(credentialId, write.provider, payload));
    return c.json({ ref }, 201);
  });

  // The key is born here and only its CSR leaves. The stored first version holds the key alone, so
  // it cannot authenticate a forwarded call until a version carrying the customer's API key is added.
  app.post("/:credentialId/fireblocks-csr", callers(["api"]), async (c) => {
    c.get("line").endpoint = "POST /credentials/{credentialId}/fireblocks-csr";
    const { credentialId } = params(c, credentialParams);
    admitProvider(c, "fireblocks");
    const { csrPem, privateKeyPem } = await generateFireblocksCsr(credentialId);
    const ref = await fromStore(
      "credentials",
      store.create(credentialId, "fireblocks", JSON.stringify({ apiSecretPem: privateKeyPem }))
    );
    return c.json({ ref, csrPem }, 201);
  });

  // Finishes a Fireblocks registration without the key leaving Safe Proxy: the customer's API key
  // joins the CSR key in a new version, and the key-only version is disabled.
  app.post("/:credentialId/fireblocks-api-key", callers(["api"]), async (c) => {
    c.get("line").endpoint = "POST /credentials/{credentialId}/fireblocks-api-key";
    const { credentialId } = params(c, credentialParams);
    admitProvider(c, "fireblocks");
    const body = fireblocksApiKeySchema.safeParse(await jsonBody(c));
    if (!body.success) throw badRequest("invalid_request");
    const versions = await fromStore("credentials", store.listVersions(credentialId));
    const latest = versions
      .filter((version) => isCredentialSecretVersionReadable(version.state))
      .at(-1);
    if (latest === undefined) throw notFound();
    const stored = storedFireblocksVersion(await fromStore("credentials", store.read(latest.ref)));
    switch (stored.holds) {
      case "api_key":
        throw conflict("credential_api_key_exists");
      case "other":
        throw badRequest("credential_payload_invalid");
      case "key_only": {
        const payload = storablePayload({
          provider: "fireblocks",
          payload: { apiKey: body.data.apiKey, apiSecretPem: stored.apiSecretPem },
        });
        if (payload === null) throw badRequest("credential_payload_invalid");
        const ref = await fromStore("credentials", store.addVersion(credentialId, payload));
        await fromStore(
          "credentials",
          store.changeVersionState(credentialId, latest.version, "disabled")
        );
        return c.json({ ref }, 201);
      }
      default: {
        const unreachable: never = stored;
        return unreachable;
      }
    }
  });

  app.post("/:credentialId/versions", callers(["api"]), async (c) => {
    c.get("line").endpoint = "POST /credentials/{credentialId}/versions";
    const { credentialId } = params(c, credentialParams);
    const { payload } = await credentialWrite(c);
    const ref = await fromStore("credentials", store.addVersion(credentialId, payload));
    return c.json({ ref }, 201);
  });

  app.get("/:credentialId/versions", callers(["api", "cron"]), async (c) => {
    c.get("line").endpoint = "GET /credentials/{credentialId}/versions";
    const { credentialId } = params(c, credentialParams);
    const versions = await fromStore("credentials", store.listVersions(credentialId));
    return c.json({ versions: versions.map(answered) });
  });

  for (const [action, change] of Object.entries(VERSION_CHANGES)) {
    app.post(`/:credentialId/versions/:version/${action}`, callers(change.callers), async (c) => {
      c.get("line").endpoint = `POST /credentials/{credentialId}/versions/{n}/${action}`;
      const { credentialId, version } = params(c, versionParams);
      const changed = await fromStore(
        "credentials",
        store.changeVersionState(credentialId, version, change.state)
      );
      return c.json(answered(changed));
    });
  }

  app.all("*", () => {
    throw notFound();
  });

  return app;
}

import type { SafeProxyCaller, SafeProxyProvider } from "@sdp/types/safe-proxy";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import {
  badRequest,
  conflict,
  forbidden,
  internal,
  notFound,
  storedCredentialNotFound,
} from "@/errors";
import { type AppEnv, bodyWithinLimit } from "@/middleware";
import { inReleaseChannel } from "@/utils";
import { CREDENTIAL_REQUEST_DEADLINE_MS, fromStore } from "./failures";
import { fireblocksCsr, generateFireblocksKey } from "./fireblocks-csr";
import {
  credentialWriteSchema,
  type GeneratedKeyWrite,
  generatedFireblocksKey,
  generatedKeyPayload,
  generatedKeyWriteSchema,
  generateSchema,
  storablePayload,
} from "./payload";
import { credentialIdSchema, versionNumberSchema } from "./ref";
import {
  type CredentialStore,
  CredentialStoreError,
  type CredentialVersion,
  type CredentialVersionTarget,
} from "./store";

const jsonSchema = z.json();

const credentialParams = z.strictObject({ credentialId: credentialIdSchema });
const versionsQuery = z.strictObject({ live: z.literal("true").optional() });
const versionParams = z.strictObject({
  credentialId: credentialIdSchema,
  version: versionNumberSchema,
});

type Callers = readonly [SafeProxyCaller, ...SafeProxyCaller[]];

// The cron service lists and destroys versions when it retires secrets; everything else is the API's.
const VERSION_CHANGES = {
  disable: { state: "disabled", callers: ["api"] },
  destroy: { state: "destroyed", callers: ["api", "cron"] },
} as const satisfies Record<string, { state: CredentialVersionTarget; callers: Callers }>;

/** Every store call of one request, under that request's single deadline. */
type StoreCall = <T>(operation: (signal: AbortSignal) => Promise<T>) => Promise<T>;

function storeCall(c: Context<AppEnv>): StoreCall {
  const signal = AbortSignal.timeout(CREDENTIAL_REQUEST_DEADLINE_MS);
  const requestLogEntry = c.get("requestLogEntry");
  return (operation) => fromStore("credentials", requestLogEntry, operation(signal));
}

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
  c.get("requestLogEntry").provider = provider;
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

function credentialWrite(c: Context<AppEnv>, body: z.infer<typeof jsonSchema>) {
  const parsed = credentialWriteSchema.safeParse(body);
  if (!parsed.success) throw badRequest("invalid_request");
  const write = parsed.data;
  admitProvider(c, write.provider);
  const payload = storablePayload(write);
  if (payload === null) throw badRequest("credential_payload_invalid");
  return { write, payload };
}

/** The customer's half joined to the key `generate` stored at `secretRef`, as JSON text to store. */
async function joinedPayload(
  c: Context<AppEnv>,
  store: CredentialStore,
  call: StoreCall,
  credentialId: string,
  write: GeneratedKeyWrite
): Promise<string> {
  admitProvider(c, write.provider);
  const keyVersion = await call((signal) => store.readFirst(credentialId, signal));
  if (keyVersion.kind !== "readable" || keyVersion.ref !== write.secretRef)
    throw storedCredentialNotFound();
  const apiSecretPem = generatedFireblocksKey(keyVersion.payload);
  if (apiSecretPem === null) throw badRequest("credential_payload_invalid");
  const payload = storablePayload({
    provider: write.provider,
    payload: { apiKey: write.payload.apiKey, apiSecretPem },
  });
  if (payload === null) throw badRequest("credential_payload_invalid");
  return payload;
}

/**
 * Safe Proxy's own credential store endpoints. Payloads never appear in an answer or a log line.
 *
 * Caller contract: one call at a time per credential id. sdp-api holds the credential's row while
 * it calls, so two calls for one id never overlap and nothing here settles a race between them.
 * A repeat after a lost answer is safe on every route.
 */
export function credentialRoutes(options: {
  store: CredentialStore;
  caller: MiddlewareHandler<AppEnv>;
}): Hono<AppEnv> {
  const { store } = options;
  const app = new Hono<AppEnv>();

  app.use(bodyWithinLimit, options.caller, async (c, next) => {
    c.get("requestLogEntry").caller = c.get("caller");
    await next();
  });

  app.post("/:credentialId", callers(["api"]), async (c) => {
    c.get("requestLogEntry").endpoint = "POST /credentials/{credentialId}";
    const call = storeCall(c);
    const { credentialId } = params(c, credentialParams);
    c.get("requestLogEntry").credential_id = credentialId;
    const { write, payload } = credentialWrite(c, await jsonBody(c));
    const ref = await call((signal) => store.create(credentialId, write.provider, payload, signal));
    return c.json({ ref }, 201);
  });

  // The key is born here and only its CSR leaves. The stored version holds the key alone, so it
  // cannot authenticate a forwarded call until a version joins the customer's API key to it.
  app.post("/:credentialId/generate", callers(["api"]), async (c) => {
    c.get("requestLogEntry").endpoint = "POST /credentials/{credentialId}/generate";
    const call = storeCall(c);
    const { credentialId } = params(c, credentialParams);
    c.get("requestLogEntry").credential_id = credentialId;
    const body = generateSchema.safeParse(await jsonBody(c));
    if (!body.success) throw badRequest("invalid_request");
    const { provider } = body.data;
    admitProvider(c, provider);
    let first = await call((signal) => store.readFirst(credentialId, signal));
    if (first.kind === "absent") {
      const apiSecretPem = await generateFireblocksKey();
      // A repeat that overlapped this one may have stored version 1 while the key was generated:
      // whichever version 1 landed is the key, read back below.
      await call(async (signal) => {
        try {
          await store.create(credentialId, provider, generatedKeyPayload(apiSecretPem), signal);
        } catch (error) {
          if (!(error instanceof CredentialStoreError && error.failure === "exists")) throw error;
        }
      });
      first = await call((signal) => store.readFirst(credentialId, signal));
    }
    switch (first.kind) {
      case "absent":
        throw internal();
      case "unreadable":
        throw conflict("credential_exists");
      case "readable": {
        // Version 1 is the key: a write that landed as a later version never answers.
        const apiSecretPem = generatedFireblocksKey(first.payload);
        if (apiSecretPem === null) throw conflict("credential_exists");
        return c.json({ ref: first.ref, csrPem: fireblocksCsr(apiSecretPem, credentialId) }, 201);
      }
      default: {
        const unreachable: never = first;
        return unreachable;
      }
    }
  });

  // A whole credential, or with `secretRef` the customer's half of one whose key `generate` made.
  app.post("/:credentialId/versions", callers(["api"]), async (c) => {
    c.get("requestLogEntry").endpoint = "POST /credentials/{credentialId}/versions";
    const call = storeCall(c);
    const { credentialId } = params(c, credentialParams);
    c.get("requestLogEntry").credential_id = credentialId;
    const body = await jsonBody(c);
    const generated = generatedKeyWriteSchema.safeParse(body);
    const payload = generated.success
      ? await joinedPayload(c, store, call, credentialId, generated.data)
      : credentialWrite(c, body).payload;
    const ref = await call((signal) => store.addVersion(credentialId, payload, signal));
    return c.json({ ref }, 201);
  });

  app.get("/:credentialId/versions", callers(["api", "cron"]), async (c) => {
    c.get("requestLogEntry").endpoint = "GET /credentials/{credentialId}/versions";
    const call = storeCall(c);
    const { credentialId } = params(c, credentialParams);
    c.get("requestLogEntry").credential_id = credentialId;
    const query = versionsQuery.safeParse(c.req.query());
    if (!query.success) throw badRequest("invalid_request");
    const listing = query.data.live === undefined ? "all" : "live";
    const versions = await call((signal) => store.listVersions(credentialId, listing, signal));
    return c.json({ versions: versions.map(answered) });
  });

  for (const [action, change] of Object.entries(VERSION_CHANGES)) {
    app.post(`/:credentialId/versions/:version/${action}`, callers(change.callers), async (c) => {
      c.get("requestLogEntry").endpoint = `POST /credentials/{credentialId}/versions/{n}/${action}`;
      const call = storeCall(c);
      const { credentialId, version } = params(c, versionParams);
      c.get("requestLogEntry").credential_id = credentialId;
      c.get("requestLogEntry").credential_version = version;
      const changed = await call((signal) =>
        store.changeVersionState(credentialId, version, change.state, signal)
      );
      return c.json(answered(changed));
    });
  }

  app.all("*", () => {
    throw notFound();
  });

  return app;
}

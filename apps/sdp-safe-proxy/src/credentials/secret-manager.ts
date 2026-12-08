import {
  type CredentialSecretVersionState,
  credentialSecretVersionChange,
} from "@sdp/types/custody";
import { z } from "zod";
import {
  type CredentialVersionId,
  parseVersionRef,
  type SecretLocation,
  secretId,
  secretName,
  versionName,
} from "./ref";
import { type CredentialStore, CredentialStoreError, type CredentialVersion } from "./store";

const API_ORIGIN = "https://secretmanager.googleapis.com";
const METADATA_ORIGIN = "http://metadata.google.internal/computeMetadata/v1";
const ACCESS_TOKEN_URL = `${METADATA_ORIGIN}/instance/service-accounts/default/token`;
const PROJECT_NUMBER_URL = `${METADATA_ORIGIN}/project/numeric-project-id`;
const REQUEST_TIMEOUT_MS = 10_000;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const VERSION_PAGE_SIZE = 25;

const GCP_STATE = {
  ENABLED: "enabled",
  DISABLED: "disabled",
  DESTROYED: "destroyed",
} as const satisfies Record<string, CredentialSecretVersionState>;

const STATE_ACTION = {
  enabled: "enable",
  disabled: "disable",
  destroyed: "destroy",
} as const satisfies Record<CredentialSecretVersionState, string>;

const gcpStateSchema = z.enum(["ENABLED", "DISABLED", "DESTROYED"]);
const versionSchema = z.object({ name: z.string(), state: gcpStateSchema });
const versionPageSchema = z.object({
  // Google's JSON omits an empty repeated field: an empty page is `{}`.
  versions: z.array(versionSchema).max(VERSION_PAGE_SIZE).default([]),
  nextPageToken: z.string().min(1).optional(),
});
const addedVersionSchema = z.object({ name: z.string() });
const accessedVersionSchema = z.object({
  name: z.string(),
  payload: z.object({ data: z.base64() }),
});
const errorSchema = z.object({ error: z.object({ status: z.string() }) });
const accessTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});
const projectNumberSchema = z.string().regex(/^[1-9][0-9]{0,24}$/);

export interface SecretManagerStoreOptions {
  location: SecretLocation;
  fetch: typeof fetch;
  now: () => number;
}

function unavailable(): CredentialStoreError {
  return new CredentialStoreError("unavailable");
}

async function errorStatus(response: Response): Promise<string | null> {
  try {
    const parsed = errorSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.error.status : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw unavailable();
  }
}

async function json<Schema extends z.ZodType>(
  response: Response,
  schema: Schema
): Promise<z.infer<Schema>> {
  if (!response.ok) throw unavailable();
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw unavailable();
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export function createSecretManagerStore(options: SecretManagerStoreOptions): CredentialStore {
  const { location } = options;
  let accessToken: { value: string; refreshAtMs: number } | null = null;
  let projectNumber: string | null = null;

  async function metadata(url: string): Promise<Response> {
    try {
      return await options.fetch(url, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw unavailable();
    }
  }

  async function token(): Promise<string> {
    if (accessToken !== null && accessToken.refreshAtMs > options.now()) return accessToken.value;
    const answer = await json(await metadata(ACCESS_TOKEN_URL), accessTokenSchema);
    accessToken = {
      value: answer.access_token,
      refreshAtMs: options.now() + answer.expires_in * 1000 - ACCESS_TOKEN_REFRESH_MARGIN_MS,
    };
    return answer.access_token;
  }

  // Secret Manager names resources by project number in what it returns; refs are issued with
  // the project id. Both spellings name this project, so both are accepted.
  async function projectSpellings(): Promise<readonly string[]> {
    if (projectNumber === null) {
      const response = await metadata(PROJECT_NUMBER_URL);
      if (!response.ok) throw unavailable();
      const parsed = projectNumberSchema.safeParse((await response.text()).trim());
      if (!parsed.success) throw unavailable();
      projectNumber = parsed.data;
    }
    return [location.projectId, projectNumber];
  }

  async function call(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>
  ): Promise<Response> {
    const bearer = await token();
    try {
      return await options.fetch(`${API_ORIGIN}/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw unavailable();
    }
  }

  async function issuedId(name: string, credentialId: string): Promise<CredentialVersionId> {
    const id = parseVersionRef(name, location, await projectSpellings());
    if (id === null || id.credentialId !== credentialId) throw unavailable();
    return id;
  }

  async function issuedRef(name: string, credentialId: string): Promise<string> {
    return versionName(location, await issuedId(name, credentialId));
  }

  async function issuedVersion(
    answered: z.infer<typeof versionSchema>,
    credentialId: string
  ): Promise<CredentialVersion> {
    const id = await issuedId(answered.name, credentialId);
    return {
      ref: versionName(location, id),
      version: id.version,
      state: GCP_STATE[answered.state],
    };
  }

  async function addVersion(credentialId: string, payload: string): Promise<string> {
    const response = await call("POST", `${secretName(location, credentialId)}:addVersion`, {
      payload: { data: Buffer.from(payload, "utf8").toString("base64") },
    });
    if (response.status === 404) throw new CredentialStoreError("not_found");
    const added = await json(response, addedVersionSchema);
    return issuedRef(added.name, credentialId);
  }

  async function readVersion(id: CredentialVersionId): Promise<CredentialVersion> {
    const response = await call("GET", versionName(location, id));
    if (response.status === 404) throw new CredentialStoreError("not_found");
    const version = await json(response, versionSchema);
    return issuedVersion(version, id.credentialId);
  }

  async function listVersions(credentialId: string): Promise<CredentialVersion[]> {
    const versions: CredentialVersion[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: String(VERSION_PAGE_SIZE) });
      if (pageToken !== undefined) query.set("pageToken", pageToken);
      const response = await call("GET", `${secretName(location, credentialId)}/versions?${query}`);
      // Only a first page can say the secret is absent; a later one going missing is a failure.
      if (response.status === 404 && pageToken === undefined) {
        throw new CredentialStoreError("not_found");
      }
      const page = await json(response, versionPageSchema);
      for (const version of page.versions) {
        versions.push(await issuedVersion(version, credentialId));
      }
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
    return versions;
  }

  return {
    async create(credentialId, provider, payload) {
      const response = await call(
        "POST",
        `projects/${location.projectId}/secrets?secretId=${secretId(location, credentialId)}`,
        {
          labels: { sdp_purpose: "provider_credentials", sdp_provider: provider },
          replication: { automatic: {} },
        }
      );
      // Retry contract: a create whose answer was lost can leave the secret with no version; the
      // repeat completes it. Only a secret holding a version is `exists`.
      if (response.status === 409) {
        if ((await listVersions(credentialId)).length > 0) throw new CredentialStoreError("exists");
        return addVersion(credentialId, payload);
      }
      await json(response, z.object({ name: z.string() }));
      return addVersion(credentialId, payload);
    },

    addVersion,

    listVersions,

    async read(ref) {
      const id = parseVersionRef(ref, location, await projectSpellings());
      if (id === null) throw new CredentialStoreError("invalid_ref");
      const response = await call("GET", `${versionName(location, id)}:access`);
      if (response.status === 404) throw new CredentialStoreError("not_found");
      // Accessing a disabled or destroyed version is refused as a failed precondition.
      if (response.status === 400 && (await errorStatus(response)) === "FAILED_PRECONDITION") {
        throw new CredentialStoreError("not_found");
      }
      const accessed = await json(response, accessedVersionSchema);
      const answered = parseVersionRef(accessed.name, location, await projectSpellings());
      if (answered === null || answered.credentialId !== id.credentialId) throw unavailable();
      if (answered.version !== id.version) throw unavailable();
      return Buffer.from(accessed.payload.data, "base64").toString("utf8");
    },

    async changeVersionState(credentialId, version, to) {
      const id = { credentialId, version };
      const current = await readVersion(id);
      const change = credentialSecretVersionChange(current.state, to);
      switch (change) {
        case "unchanged":
          return current;
        case "refused":
          throw new CredentialStoreError("transition_refused");
        case "apply": {
          const response = await call(
            "POST",
            `${versionName(location, id)}:${STATE_ACTION[to]}`,
            {}
          );
          if (response.status === 404) throw new CredentialStoreError("not_found");
          const changed = await json(response, versionSchema);
          return issuedVersion(changed, credentialId);
        }
        default: {
          const unreachable: never = change;
          return unreachable;
        }
      }
    },
  };
}

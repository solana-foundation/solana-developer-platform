import {
  type CredentialSecretVersionState,
  credentialSecretVersionChange,
  isCredentialSecretVersionLive,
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
import {
  type CredentialStore,
  type CredentialStoreError,
  type CredentialVersion,
  type CredentialVersionListing,
  type CredentialVersionTarget,
  type FirstVersion,
  storeRefusal,
  storeUnavailable,
} from "./store";

const API_ORIGIN = "https://secretmanager.googleapis.com";
const METADATA_ORIGIN = "http://metadata.google.internal/computeMetadata/v1";
const ACCESS_TOKEN_URL = `${METADATA_ORIGIN}/instance/service-accounts/default/token`;
const PROJECT_ID_URL = `${METADATA_ORIGIN}/project/project-id`;
const PROJECT_NUMBER_URL = `${METADATA_ORIGIN}/project/numeric-project-id`;
const HOP_TIMEOUT_MS = 10_000;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const VERSION_PAGE_SIZE = 25;
const VERSION_DESTROY_DELAY_SECONDS = 86_400;

const GCP_STATE = {
  ENABLED: "enabled",
  DISABLED: "disabled",
  DESTROYED: "destroyed",
} as const satisfies Record<string, CredentialSecretVersionState>;

const LIVE_VERSION_FILTER = `state:(${Object.entries(GCP_STATE)
  .filter(([, state]) => isCredentialSecretVersionLive(state))
  .map(([name]) => name)
  .join(" OR ")})`;

const STATE_ACTION = {
  disabled: "disable",
  destroyed: "destroy",
} as const satisfies Record<CredentialVersionTarget, string>;

const gcpStateSchema = z.enum(["ENABLED", "DISABLED", "DESTROYED"]);
const versionSchema = z.object({
  name: z.string(),
  state: gcpStateSchema,
  scheduledDestroyTime: z.string().min(1).optional(),
});
const versionPageSchema = z.object({
  // Google's JSON omits an empty repeated field: an empty page is `{}`.
  versions: z.array(versionSchema).max(VERSION_PAGE_SIZE).default([]),
  nextPageToken: z.string().min(1).optional(),
});
const namedResourceSchema = z.object({ name: z.string() });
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

const FAILED_PRECONDITION = "FAILED_PRECONDITION";

export interface SecretManagerStoreOptions {
  location: SecretLocation;
  /** The number of `location.projectId`, from `hostProjectNumber`. */
  projectNumber: string;
  fetch: typeof fetch;
  now: () => number;
}

/** Google's status name for a refusal, read from its error body; the body itself is never kept. */
async function errorStatus(response: Response): Promise<string> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return "unparsed";
    throw storeUnavailable(`${response.status} unreadable`);
  }
  const parsed = errorSchema.safeParse(body);
  return parsed.success ? parsed.data.error.status : "unparsed";
}

async function refusedAnswer(source: string, response: Response): Promise<CredentialStoreError> {
  return storeUnavailable(`${source} ${response.status} ${await errorStatus(response)}`);
}

async function json<Schema extends z.ZodType>(
  source: string,
  response: Response,
  schema: Schema
): Promise<z.infer<Schema>> {
  if (!response.ok) throw await refusedAnswer(source, response);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw storeUnavailable(`${source} ${response.status} unreadable`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw storeUnavailable(`${source} ${response.status} malformed`);
  return parsed.data;
}

function versionState(answered: z.infer<typeof versionSchema>): CredentialSecretVersionState {
  if (answered.state === "DISABLED" && answered.scheduledDestroyTime !== undefined) {
    return "destroy_scheduled";
  }
  return GCP_STATE[answered.state];
}

function versionFilter(listing: CredentialVersionListing): string | null {
  switch (listing) {
    case "all":
      return null;
    case "live":
      return LIVE_VERSION_FILTER;
    default: {
      const unreachable: never = listing;
      return unreachable;
    }
  }
}

function hopSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(HOP_TIMEOUT_MS)]);
}

function unanswered(source: string, signal: AbortSignal): CredentialStoreError {
  return storeUnavailable(`${source} ${signal.aborted ? "deadline" : "no answer"}`);
}

async function metadataText(fetchFn: typeof fetch, url: string): Promise<string> {
  const response = await fetchFn(url, {
    headers: { "Metadata-Flavor": "Google" },
    redirect: "error",
    signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`metadata ${response.status}`);
  return (await response.text()).trim();
}

/**
 * The number of the project Safe Proxy runs in, which Secret Manager uses in the names it returns.
 *
 * @throws At start-up when `projectId` is not the project Safe Proxy runs in: credentials are kept
 * in Safe Proxy's own project only.
 */
export async function hostProjectNumber(projectId: string, fetchFn: typeof fetch): Promise<string> {
  const [hostProjectId, number] = await Promise.all([
    metadataText(fetchFn, PROJECT_ID_URL),
    metadataText(fetchFn, PROJECT_NUMBER_URL),
  ]);
  if (hostProjectId !== projectId) {
    throw new Error("invalid settings: GCP_SECRET_MANAGER_PROJECT_ID is not this project");
  }
  const parsed = projectNumberSchema.safeParse(number);
  if (!parsed.success) throw new Error("metadata project number malformed");
  return parsed.data;
}

interface SecretManagerClient {
  call(
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | null,
    signal: AbortSignal
  ): Promise<Response>;
}

function createSecretManagerClient(options: {
  fetch: typeof fetch;
  now: () => number;
}): SecretManagerClient {
  let accessToken: { value: string; refreshAtMs: number } | null = null;

  async function metadata(url: string, signal: AbortSignal): Promise<Response> {
    try {
      return await options.fetch(url, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal: hopSignal(signal),
      });
    } catch {
      throw unanswered("metadata", signal);
    }
  }

  async function token(signal: AbortSignal): Promise<string> {
    if (accessToken !== null && accessToken.refreshAtMs > options.now()) return accessToken.value;
    const answer = await json(
      "metadata",
      await metadata(ACCESS_TOKEN_URL, signal),
      accessTokenSchema
    );
    accessToken = {
      value: answer.access_token,
      refreshAtMs: options.now() + answer.expires_in * 1000 - ACCESS_TOKEN_REFRESH_MARGIN_MS,
    };
    return answer.access_token;
  }

  async function call(
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | null,
    signal: AbortSignal
  ): Promise<Response> {
    const bearer = await token(signal);
    try {
      return await options.fetch(`${API_ORIGIN}/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: body === null ? null : JSON.stringify(body),
        redirect: "error",
        signal: hopSignal(signal),
      });
    } catch {
      throw unanswered("secret manager", signal);
    }
  }

  return { call };
}

export function createSecretManagerStore(options: SecretManagerStoreOptions): CredentialStore {
  const { location } = options;
  // Secret Manager names resources by project number in what it returns; refs are issued with
  // the project id. Both spellings name this project, so both are accepted.
  const projectSpellings: readonly string[] = [location.projectId, options.projectNumber];
  const { call } = createSecretManagerClient(options);

  function issuedId(name: string, credentialId: string): CredentialVersionId {
    const id = parseVersionRef(name, location, projectSpellings);
    if (id === null || id.credentialId !== credentialId) {
      throw storeUnavailable("secret manager answered another version");
    }
    return id;
  }

  function issuedVersion(
    answered: z.infer<typeof versionSchema>,
    credentialId: string
  ): CredentialVersion {
    const id = issuedId(answered.name, credentialId);
    return {
      ref: versionName(location, id),
      version: id.version,
      state: versionState(answered),
    };
  }

  async function addVersion(
    credentialId: string,
    payload: string,
    signal: AbortSignal
  ): Promise<CredentialVersionId> {
    const response = await call(
      "POST",
      `${secretName(location, credentialId)}:addVersion`,
      { payload: { data: Buffer.from(payload, "utf8").toString("base64") } },
      signal
    );
    if (response.status === 404) throw storeRefusal("not_found");
    const added = await json("secret manager", response, namedResourceSchema);
    return issuedId(added.name, credentialId);
  }

  async function readVersion(
    id: CredentialVersionId,
    signal: AbortSignal
  ): Promise<CredentialVersion> {
    const response = await call("GET", versionName(location, id), null, signal);
    if (response.status === 404) throw storeRefusal("not_found");
    const version = await json("secret manager", response, versionSchema);
    return issuedVersion(version, id.credentialId);
  }

  async function listVersions(
    credentialId: string,
    listing: CredentialVersionListing,
    signal: AbortSignal
  ): Promise<CredentialVersion[]> {
    const versions: CredentialVersion[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: String(VERSION_PAGE_SIZE) });
      const filter = versionFilter(listing);
      if (filter !== null) query.set("filter", filter);
      if (pageToken !== undefined) query.set("pageToken", pageToken);
      const response = await call(
        "GET",
        `${secretName(location, credentialId)}/versions?${query}`,
        null,
        signal
      );
      // Only a first page can say the secret is absent; a later one going missing is a failure.
      if (response.status === 404 && pageToken === undefined) throw storeRefusal("not_found");
      const page = await json("secret manager", response, versionPageSchema);
      for (const answered of page.versions) {
        const version = issuedVersion(answered, credentialId);
        if (filter === null || isCredentialSecretVersionLive(version.state)) versions.push(version);
      }
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
    // Google lists newest first; the store answers oldest first.
    return versions.sort((left, right) => left.version - right.version);
  }

  async function changeVersionState(
    credentialId: string,
    version: number,
    to: CredentialVersionTarget,
    signal: AbortSignal
  ): Promise<CredentialVersion> {
    const id = { credentialId, version };
    // A change racing another (a destroy from the cron service) is refused by Google as a failed
    // precondition; the state it left is read and decided once more.
    for (const attempt of ["first", "after_concurrent_change"] as const) {
      const current = await readVersion(id, signal);
      const change = credentialSecretVersionChange(current.state, to);
      switch (change) {
        case "unchanged":
          return current;
        case "refused":
          // Only a version destroyed or scheduled for it refuses being disabled.
          throw storeRefusal("version_destroyed");
        case "apply": {
          const response = await call(
            "POST",
            `${versionName(location, id)}:${STATE_ACTION[to]}`,
            {},
            signal
          );
          if (response.status === 404) throw storeRefusal("not_found");
          if (response.status === 400) {
            const status = await errorStatus(response);
            if (status === FAILED_PRECONDITION && attempt === "first") continue;
            throw storeUnavailable(`secret manager 400 ${status}`);
          }
          const changed = await json("secret manager", response, versionSchema);
          return issuedVersion(changed, credentialId);
        }
        default: {
          const unreachable: never = change;
          return unreachable;
        }
      }
    }
    throw storeUnavailable("secret manager version kept changing");
  }

  async function access(id: CredentialVersionId, signal: AbortSignal): Promise<FirstVersion> {
    const ref = versionName(location, id);
    const response = await call("GET", `${ref}:access`, null, signal);
    if (response.status === 404) return { kind: "absent" };
    if (response.status === 400) {
      const status = await errorStatus(response);
      if (status === FAILED_PRECONDITION) return { kind: "unreadable", ref };
      throw storeUnavailable(`secret manager 400 ${status}`);
    }
    const accessed = await json("secret manager", response, accessedVersionSchema);
    if (issuedId(accessed.name, id.credentialId).version !== id.version) {
      throw storeUnavailable("secret manager answered another version");
    }
    return {
      kind: "readable",
      ref,
      payload: Buffer.from(accessed.payload.data, "base64").toString("utf8"),
    };
  }

  return {
    async create(credentialId, provider, payload, signal) {
      const response = await call(
        "POST",
        `projects/${location.projectId}/secrets?secretId=${secretId(location, credentialId)}`,
        {
          labels: { sdp_purpose: "provider_credentials", sdp_provider: provider },
          replication: { automatic: {} },
          versionDestroyTtl: `${VERSION_DESTROY_DELAY_SECONDS}s`,
        },
        signal
      );
      // Retry contract: a create whose answer was lost can leave the secret with no version; the
      // repeat completes it. Only a secret holding a version is `exists`.
      if (response.status === 409) {
        if ((await access({ credentialId, version: 1 }, signal)).kind !== "absent") {
          throw storeRefusal("exists");
        }
      } else {
        await json("secret manager", response, namedResourceSchema);
      }
      return versionName(location, await addVersion(credentialId, payload, signal));
    },

    async addVersion(credentialId, payload, signal) {
      return versionName(location, await addVersion(credentialId, payload, signal));
    },

    listVersions,

    async read(ref, signal) {
      const id = parseVersionRef(ref, location, projectSpellings);
      if (id === null) throw storeRefusal("invalid_ref");
      const accessed = await access(id, signal);
      switch (accessed.kind) {
        case "readable":
          return accessed.payload;
        case "absent":
        case "unreadable":
          throw storeRefusal("not_found");
        default: {
          const unreachable: never = accessed;
          return unreachable;
        }
      }
    },

    versionOf(ref) {
      return parseVersionRef(ref, location, projectSpellings);
    },

    readFirst(credentialId, signal) {
      return access({ credentialId, version: 1 }, signal);
    },

    changeVersionState,
  };
}

export interface PinnedSecretVersion {
  projectId: string;
  secretId: string;
  version: number;
}

export type PinnedSecretAccess = { kind: "readable"; payload: string } | { kind: "unreadable" };

export type PinnedSecretReader = (
  pin: PinnedSecretVersion,
  signal: AbortSignal
) => Promise<PinnedSecretAccess>;

export function createPinnedSecretReader(options: {
  projectNumber: string;
  fetch: typeof fetch;
  now: () => number;
}): PinnedSecretReader {
  const { call } = createSecretManagerClient(options);
  return async (pin, signal) => {
    const names = [pin.projectId, options.projectNumber].map(
      (project) => `projects/${project}/secrets/${pin.secretId}/versions/${pin.version}`
    );
    const response = await call("GET", `${names[0]}:access`, null, signal);
    if (response.status === 404) return { kind: "unreadable" };
    if (response.status === 400) {
      const status = await errorStatus(response);
      if (status === FAILED_PRECONDITION) return { kind: "unreadable" };
      throw storeUnavailable(`secret manager 400 ${status}`);
    }
    const accessed = await json("secret manager", response, accessedVersionSchema);
    if (!names.includes(accessed.name)) {
      throw storeUnavailable("secret manager answered another version");
    }
    return {
      kind: "readable",
      payload: Buffer.from(accessed.payload.data, "base64").toString("utf8"),
    };
  };
}

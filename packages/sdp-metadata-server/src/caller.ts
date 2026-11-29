const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const METADATA_TIMEOUT_MS = 10_000;

export const IDENTITY_TOKEN_REFETCH_AFTER_SECONDS = 240;

export const IDENTITY_TOKEN_ERROR_CODES = [
  "invalid_destination",
  "metadata_unreachable",
  "metadata_refused",
  "empty_token",
] as const;
export type IdentityTokenErrorCode = (typeof IDENTITY_TOKEN_ERROR_CODES)[number];

export class IdentityTokenError extends Error {
  readonly status: number | undefined;

  constructor(
    message: string,
    public readonly code: IdentityTokenErrorCode,
    details: { status?: number; cause?: unknown } = {}
  ) {
    super(message, { cause: details.cause });
    this.name = "IdentityTokenError";
    this.status = details.status;
  }
}

const heldTokens = new Map<string, { token: Promise<string>; fetchedAt: number }>();

export function createIdentityTokenProvider(destination: {
  url: string;
  audience: string;
  urlSetting: string;
  audienceSetting: string;
}): () => Promise<string> {
  const audience = destination.audience.trim();
  assertDestinationMatchesAudience({ ...destination, audience });

  return () => {
    const held = heldTokens.get(audience);
    if (held && Date.now() - held.fetchedAt < IDENTITY_TOKEN_REFETCH_AFTER_SECONDS * 1000) {
      return held.token;
    }
    const fetched = { token: fetchIdentityToken(audience), fetchedAt: Date.now() };
    heldTokens.set(audience, fetched);
    fetched.token.catch(() => {
      if (heldTokens.get(audience) === fetched) heldTokens.delete(audience);
    });
    return fetched.token;
  };
}

async function fetchIdentityToken(audience: string): Promise<string> {
  const endpoint = new URL(METADATA_IDENTITY_URL);
  endpoint.searchParams.set("audience", audience);
  endpoint.searchParams.set("format", "full");
  let response: Response;
  let body: string;
  try {
    response = await fetch(endpoint, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    body = response.ok ? await response.text() : "";
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : "unknown error";
    throw new IdentityTokenError(
      `Identity token request did not complete: ${reason}`,
      "metadata_unreachable",
      { cause }
    );
  }
  if (!response.ok) {
    throw new IdentityTokenError(
      `Identity token request failed with HTTP ${response.status}`,
      "metadata_refused",
      { status: response.status }
    );
  }

  const token = body.trim();
  if (!token) {
    throw new IdentityTokenError("Identity token response was empty", "empty_token");
  }
  return token;
}

function assertDestinationMatchesAudience(input: {
  url: string;
  audience: string;
  urlSetting: string;
  audienceSetting: string;
}): void {
  const { urlSetting, audienceSetting } = input;
  let destination: URL;
  let trustedAudience: URL;
  try {
    destination = new URL(input.url);
    trustedAudience = new URL(input.audience);
  } catch {
    throw new IdentityTokenError(
      `${urlSetting} and ${audienceSetting} must be valid URLs`,
      "invalid_destination"
    );
  }

  const hasCredentials =
    destination.username ||
    destination.password ||
    trustedAudience.username ||
    trustedAudience.password;
  if (
    destination.protocol !== "https:" ||
    trustedAudience.protocol !== "https:" ||
    destination.origin !== trustedAudience.origin ||
    hasCredentials
  ) {
    throw new IdentityTokenError(
      `${urlSetting} must use HTTPS and match the ${audienceSetting} origin`,
      "invalid_destination"
    );
  }
}

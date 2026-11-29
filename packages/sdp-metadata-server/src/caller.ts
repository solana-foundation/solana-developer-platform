const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const METADATA_TIMEOUT_MS = 10_000;

export const IDENTITY_TOKEN_REFETCH_AFTER_SECONDS = 240;

const heldTokens = new Map<string, { token: Promise<string>; fetchedAt: number }>();

export function createIdentityTokenProvider(destination: {
  url: string;
  audience: string;
  urlSetting: string;
  audienceSetting: string;
}): () => Promise<string> {
  const audience = settingWithoutWhitespace(destination.audience, destination.audienceSetting);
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

function settingWithoutWhitespace(value: string, setting: string): string {
  const trimmed = value.trim();
  if (/[\s\p{Cc}]/u.test(trimmed)) {
    throw new Error(`${setting} must not contain whitespace or control characters`);
  }
  return trimmed;
}

async function fetchIdentityToken(audience: string): Promise<string> {
  const endpoint = new URL(METADATA_IDENTITY_URL);
  endpoint.searchParams.set("audience", audience);
  endpoint.searchParams.set("format", "full");
  const response = await fetch(endpoint, {
    headers: { "Metadata-Flavor": "Google" },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Identity token request failed with HTTP ${response.status}`);
  }

  const token = (await response.text()).trim();
  if (!token) {
    throw new Error("Identity token response was empty");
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
    throw new Error(`${urlSetting} and ${audienceSetting} must be valid URLs`);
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
    throw new Error(`${urlSetting} must use HTTPS and match the ${audienceSetting} origin`);
  }
}

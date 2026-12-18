/** The services Safe Proxy admits, each under its own identity. */
export const SAFE_PROXY_CALLERS = ["api", "cron"] as const;
export type SafeProxyCaller = (typeof SAFE_PROXY_CALLERS)[number];

/** The custody providers whose requests leave SDP through Safe Proxy. */
export const SAFE_PROXY_PROVIDERS = ["fireblocks", "privy"] as const;
export type SafeProxyProvider = (typeof SAFE_PROXY_PROVIDERS)[number];

/** Names the caller when Safe Proxy runs on the developer's machine instead of Cloud Run. */
export const SAFE_PROXY_LOCAL_CALLER_HEADER = "x-safe-proxy-local-caller";

/** Internal telemetry only. Never authorizes a request or travels to a provider. */
export const SAFE_PROXY_ORGANIZATION_HEADER = "sdp-organization-id";
export const SAFE_PROXY_ORGANIZATION_PATTERN = /^org_[A-Za-z0-9_-]{1,96}$/;

/** Present, with the value `1`, on an answer the provider gave; absent on Safe Proxy's own. */
export const SAFE_PROXY_FROM_PROVIDER_HEADER = "sdp-safe-proxy-from-provider";

/**
 * The exact secret version a BYOK request authenticates with. Absent, the request uses the
 * deployment's own credential for the provider.
 */
export const SAFE_PROXY_CREDENTIAL_REF_HEADER = "sdp-credential-ref";

export const SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER = "sdp-fireblocks-api-key";

export const SAFE_PROXY_CREDENTIAL_ID_PATTERN =
  /^pcred_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const SAFE_PROXY_VERSION_NUMBER_PATTERN = /^[1-9][0-9]{0,9}$/;

/** The `error` field of every answer Safe Proxy gives itself, rather than relays from a provider. */
export const SAFE_PROXY_ERROR_CODES = [
  "sdp_safe_proxy_invalid_request",
  "sdp_safe_proxy_credential_payload_invalid",
  "sdp_safe_proxy_unauthorized",
  "sdp_safe_proxy_provider_not_allowed",
  "sdp_safe_proxy_cluster_not_allowed",
  "sdp_safe_proxy_endpoint_not_allowed",
  "sdp_safe_proxy_api_key_header_not_allowed",
  "sdp_safe_proxy_body_not_allowed",
  "sdp_safe_proxy_provider_not_in_release_channel",
  "sdp_safe_proxy_custody_mode_not_allowed_on_cluster",
  "sdp_safe_proxy_caller_not_allowed",
  "sdp_safe_proxy_credential_ref_invalid",
  "sdp_safe_proxy_credential_not_found",
  "sdp_safe_proxy_credential_unusable",
  "sdp_safe_proxy_not_found",
  "sdp_safe_proxy_credential_exists",
  "sdp_safe_proxy_credential_version_destroyed",
  "sdp_safe_proxy_payload_too_large",
  "sdp_safe_proxy_asset_catalogue_unavailable",
  "sdp_safe_proxy_provider_unreachable",
  "sdp_safe_proxy_caller_check_unavailable",
  "sdp_safe_proxy_credential_store_unavailable",
  "sdp_safe_proxy_internal",
] as const;
export type SafeProxyErrorCode = (typeof SAFE_PROXY_ERROR_CODES)[number];

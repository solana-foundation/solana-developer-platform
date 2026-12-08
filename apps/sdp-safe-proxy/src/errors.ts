import type { SafeProxyErrorCode } from "@sdp/types/safe-proxy";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

function answer(
  status: ContentfulStatusCode,
  body: { error: SafeProxyErrorCode; ref?: string }
): HTTPException {
  return new HTTPException(status, { message: body.error, res: Response.json(body, { status }) });
}

type ForbiddenName =
  | "provider_not_allowed"
  | "cluster_not_allowed"
  | "endpoint_not_allowed"
  | "body_not_allowed"
  | "provider_not_in_release_channel"
  | "caller_not_allowed"
  | "credential_ref_invalid";

export const badRequest = (name: "invalid_request" | "credential_payload_invalid") =>
  answer(400, { error: `sdp_safe_proxy_${name}` });
export const unauthorized = () => answer(401, { error: "sdp_safe_proxy_unauthorized" });
export const forbidden = (name: ForbiddenName) => answer(403, { error: `sdp_safe_proxy_${name}` });
export const credentialNotFound = () =>
  answer(403, { error: "sdp_safe_proxy_credential_not_found" });
export const credentialUnusable = () =>
  answer(403, { error: "sdp_safe_proxy_credential_unusable" });
export const notFound = () => answer(404, { error: "sdp_safe_proxy_not_found" });
export const conflict = (name: "credential_exists" | "credential_version_destroyed") =>
  answer(409, { error: `sdp_safe_proxy_${name}` });
/** Names the version that already holds the API key, so a repeat learns the ref it lost. */
export const apiKeyExists = (ref: string) =>
  answer(409, { error: "sdp_safe_proxy_credential_api_key_exists", ref });
export const payloadTooLarge = () => answer(413, { error: "sdp_safe_proxy_payload_too_large" });
export const badGateway = () => answer(502, { error: "sdp_safe_proxy_provider_unreachable" });
export const serviceUnavailable = () =>
  answer(503, { error: "sdp_safe_proxy_caller_check_unavailable" });
export const credentialStoreUnavailable = () =>
  answer(503, { error: "sdp_safe_proxy_credential_store_unavailable" });
export const internal = () => answer(500, { error: "sdp_safe_proxy_internal" });

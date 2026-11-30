import { renderLlmsTxt } from "@sdp/api-catalog/ai-discovery";
import { resolveSdpReleaseChannel, type SdpReleaseChannel } from "@sdp/types/release-channels";
import { DEFAULT_SDP_API_URL, DEFAULT_SDP_DOCS_URL, toDeploymentUrls } from "@sdp/types/site";
import { Hono } from "hono";
import { publicRoute } from "@/middleware/require-action";
import { createPublicOpenApiDocument, publicApiOriginOf } from "@/openapi/spec";
import type { Env } from "@/types/env";

export const llms = new Hono<{ Bindings: Env }>();

/**
 * The deployment's discovery file: its channel's families, with its own API and docs URLs.
 * The docs are the dashboard's (`FRONTEND_URL`), which serves them under `/docs`.
 */
function renderBody(
  releaseChannel: SdpReleaseChannel,
  apiOrigin: string | undefined,
  frontendUrl: string | undefined
): string {
  const body = renderLlmsTxt({
    audience: "api",
    document: createPublicOpenApiDocument({ releaseChannel, apiOrigin }),
  });
  const dashboard = publicApiOriginOf({ PUBLIC_API_ORIGIN: frontendUrl });
  return toDeploymentUrls(body, {
    docsUrl: dashboard ? `${dashboard}/docs` : DEFAULT_SDP_DOCS_URL,
    apiUrl: apiOrigin ?? DEFAULT_SDP_API_URL,
  });
}

/** One body per release channel and deployment, built on first request. */
const bodies = new Map<string, string>();

llms.get("/", publicRoute("AI discovery resource"), (c) => {
  const releaseChannel = resolveSdpReleaseChannel(c.env.SDP_RELEASE_CHANNEL);
  const apiOrigin = publicApiOriginOf(c.env);
  const key = `${releaseChannel} ${apiOrigin ?? ""} ${c.env.FRONTEND_URL ?? ""}`;
  let body = bodies.get(key);
  if (body === undefined) {
    body = renderBody(releaseChannel, apiOrigin, c.env.FRONTEND_URL);
    bodies.set(key, body);
  }
  c.header("Content-Type", "text/plain; charset=utf-8");
  c.header("Cache-Control", "public, max-age=3600");
  return c.body(body);
});

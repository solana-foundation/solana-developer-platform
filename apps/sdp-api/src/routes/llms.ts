import { renderLlmsTxt } from "@sdp/api-catalog/ai-discovery";
import { resolveSdpDeploymentUrls, toDeploymentUrls } from "@sdp/types/site";
import { Hono } from "hono";
import { publicRoute } from "@/middleware/require-action";
import { createPublicOpenApiDocument, publicDocumentOptions } from "@/openapi/spec";
import type { Env } from "@/types/env";

export const llms = new Hono<{ Bindings: Env }>();

/** One body per release channel and deployment, built on first request. */
const bodies = new Map<string, string>();

llms.get("/", publicRoute("AI discovery resource"), (c) => {
  const options = publicDocumentOptions(c.env);
  const key = JSON.stringify(options);
  let body = bodies.get(key);
  if (body === undefined) {
    const text = renderLlmsTxt({
      audience: "api",
      document: createPublicOpenApiDocument(options),
    });
    body = toDeploymentUrls(
      text,
      resolveSdpDeploymentUrls({ docsUrl: options.docsUrl, apiUrl: options.apiOrigin })
    );
    bodies.set(key, body);
  }
  c.header("Content-Type", "text/plain; charset=utf-8");
  c.header("Cache-Control", "public, max-age=3600");
  return c.body(body);
});

import {
  type CallerIdentity,
  CallerIdentityError,
  createCallerIdentityVerifier,
} from "@sdp/metadata-server/receiver";
import {
  SAFE_PROXY_CALLERS,
  SAFE_PROXY_LOCAL_CALLER_HEADER,
  SAFE_PROXY_ORGANIZATION_HEADER,
  SAFE_PROXY_ORGANIZATION_PATTERN,
  type SafeProxyCaller,
} from "@sdp/types/safe-proxy";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { RequestIdVariables } from "hono/request-id";
import type { JWTVerifyGetKey } from "jose";
import { forbidden, payloadTooLarge, serviceUnavailable, unauthorized } from "./errors";
import { type RequestLogEntry, writeRequestLog } from "./logger";

export type AppEnv = {
  Variables: RequestIdVariables & { requestLogEntry: RequestLogEntry; caller: SafeProxyCaller };
};

const MAX_BODY_BYTES = 1024 * 1024;

export const logRequest: MiddlewareHandler<AppEnv> = async (c, next) => {
  const startedAt = Date.now();
  const requestLogEntry: RequestLogEntry = {
    request_id: c.get("requestId"),
    organization_id: null,
    caller: null,
    provider: null,
    cluster: null,
    endpoint: null,
    custody_mode: null,
    resource: null,
    credential_id: null,
    credential_version: null,
    error: null,
    store_cause: null,
    status: 0,
    duration_ms: 0,
  };
  c.set("requestLogEntry", requestLogEntry);
  await next();
  c.header("X-Request-Id", requestLogEntry.request_id);
  requestLogEntry.status = c.res.status;
  requestLogEntry.duration_ms = Date.now() - startedAt;
  // Only an authenticated service may attribute a call. Bad metadata cannot block a request.
  const organizationId = c.req.header(SAFE_PROXY_ORGANIZATION_HEADER);
  if (
    requestLogEntry.caller !== null &&
    organizationId &&
    SAFE_PROXY_ORGANIZATION_PATTERN.test(organizationId)
  ) {
    requestLogEntry.organization_id = organizationId;
  }
  writeRequestLog(requestLogEntry);
};

export const bodyWithinLimit = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: () => {
    throw payloadTooLarge();
  },
});

export function googleCaller(options: {
  audience: string;
  keys: JWTVerifyGetKey;
  maxTokenAgeSeconds: number;
  callerEmails: Record<SafeProxyCaller, string>;
}): MiddlewareHandler<AppEnv> {
  const verify = createCallerIdentityVerifier({
    audience: options.audience,
    keys: options.keys,
    maxTokenAgeSeconds: options.maxTokenAgeSeconds,
    now: Date.now,
  });
  return async (c, next) => {
    let identity: CallerIdentity;
    try {
      identity = await verify(c.req.header("authorization"));
    } catch (error) {
      if (!(error instanceof CallerIdentityError)) throw error;
      throw error.code === "keys_unavailable" ? serviceUnavailable() : unauthorized();
    }
    const caller = SAFE_PROXY_CALLERS.find((name) => options.callerEmails[name] === identity.email);
    if (caller === undefined) throw forbidden("caller_not_allowed");
    c.set("caller", caller);
    await next();
  };
}

export function localCaller(listensOn: {
  hostname: string;
  port: number;
}): MiddlewareHandler<AppEnv> {
  const host = `${listensOn.hostname}:${listensOn.port}`;
  return async (c, next) => {
    const named = c.req.header(SAFE_PROXY_LOCAL_CALLER_HEADER);
    const caller = SAFE_PROXY_CALLERS.find((name) => name === named);
    if (c.req.header("host") !== host || caller === undefined) throw unauthorized();
    c.set("caller", caller);
    await next();
  };
}

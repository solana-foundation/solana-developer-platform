import { scrubTelemetry } from "@sdp/redaction/scrub";
import type { CustodyMode } from "@sdp/types/custody";
import type { SafeProxyCaller, SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import pino from "pino";
import type { EndpointResource } from "./endpoints/endpoint";

export interface RequestLogEntry {
  request_id: string;
  organization_id: string | null;
  caller: SafeProxyCaller | null;
  provider: SafeProxyProvider | null;
  cluster: SolanaCluster | null;
  endpoint: string | null;
  custody_mode: CustodyMode | null;
  resource: EndpointResource | null;
  credential_id: string | null;
  credential_version: number | null;
  error: string | null;
  // Why the credential store could not answer; never a body or a payload.
  store_cause: string | null;
  status: number;
  duration_ms: number;
}

const REQUEST_EVENT = "sdp_safe_proxy_request";

const SEVERITY = { info: "INFO", warn: "WARNING", error: "ERROR" } as const;

export const logger = pino({
  base: undefined,
  messageKey: "message",
  hooks: {
    logMethod(args, method) {
      // SAFETY: the scrubber returns each argument with its type unchanged.
      method.apply(this, args.map((argument) => scrubTelemetry(argument)) as typeof args);
    },
  },
});

function levelFor(status: number): keyof typeof SEVERITY {
  if (status >= 500) return "error";
  return status >= 400 ? "warn" : "info";
}

export function writeRequestLog(requestLogEntry: RequestLogEntry): void {
  const level = levelFor(requestLogEntry.status);
  logger[level](
    { event: REQUEST_EVENT, severity: SEVERITY[level], ...requestLogEntry },
    REQUEST_EVENT
  );
}

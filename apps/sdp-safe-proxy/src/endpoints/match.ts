import { SAFE_PROXY_PROVIDERS, type SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { deployment } from "@/deployment";
import {
  type AllowedEndpoint,
  type EndpointResource,
  type EndpointResourceName,
  endpointResourceNameSchema,
  type ProviderDeclaration,
} from "./endpoint";
import { FIREBLOCKS } from "./fireblocks";
import {
  createRpcIntent,
  createTransferIntent,
  listTransferIntents,
  PRIVY,
  readTransferAction,
  readTransferIntent,
  rejectTransferIntent,
  signTransaction,
} from "./privy";

export const PROVIDER_DECLARATIONS = {
  fireblocks: FIREBLOCKS,
  privy: PRIVY,
} as const satisfies Record<SafeProxyProvider, ProviderDeclaration>;

export interface ProviderRequest {
  provider: string;
  cluster: string;
  method: string;
  path: string;
  body: string;
}

type MatchedResource =
  | { operation: "create_intent" | "direct_sign"; resource: { wallet: string } }
  | { operation: "read_intent" | "reject_intent"; resource: { transaction: string } }
  | { operation: "forward"; resource: EndpointResource };

export type MatchResult =
  | (MatchedResource & {
      allowed: true;
      provider: SafeProxyProvider;
      cluster: SolanaCluster;
      host: string;
      endpoint: AllowedEndpoint;
    })
  | {
      allowed: false;
      code:
        | "provider_not_allowed"
        | "cluster_not_allowed"
        | "endpoint_not_allowed"
        | "body_not_allowed";
    };

type PatternSegment =
  | { is: "literal"; value: string }
  | { is: "parameter"; name: EndpointResourceName; parameter: z.ZodType<string> };

const segmentsSchema = z.array(z.string().regex(/^[A-Za-z0-9_-]+$/));

function pathSegments(path: string): string[] | null {
  if (!path.startsWith("/")) return null;
  const segments = segmentsSchema.safeParse(path.slice(1).split("/"));
  return segments.success ? segments.data : null;
}

function patternSegment(endpoint: AllowedEndpoint, segment: string): PatternSegment {
  const placeholder = /^\{(.+)\}$/.exec(segment)?.[1];
  if (placeholder === undefined) return { is: "literal", value: segment };
  const name = endpointResourceNameSchema.parse(placeholder);
  const parameter = endpoint.parameters[name];
  if (parameter === undefined) throw new Error(`${endpoint.path} declares no parameter ${name}`);
  return { is: "parameter", name, parameter };
}

function patternSegments(endpoint: AllowedEndpoint): PatternSegment[] {
  return endpoint.path
    .slice(1)
    .split("/")
    .map((segment) => patternSegment(endpoint, segment));
}

function segmentAccepts(pattern: PatternSegment, segment: string): boolean {
  return pattern.is === "literal"
    ? pattern.value === segment
    : pattern.parameter.safeParse(segment).success;
}

const querySchema = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[A-Za-z][A-Za-z_]*$/),
      value: z.string().regex(/^(?:[A-Za-z0-9._~*+-]|%[0-9A-Fa-f]{2})+$/),
    })
  )
  .refine((pairs) => new Set(pairs.map((pair) => pair.name)).size === pairs.length);

export const providerSchema = z.enum(SAFE_PROXY_PROVIDERS);

function queryNames(query: string): string[] | null {
  const pairs = querySchema.safeParse(
    query.split("&").map((pair) => {
      const [name, ...value] = pair.split("=");
      return { name, value: value.join("=") };
    })
  );
  return pairs.success ? pairs.data.map((pair) => pair.name) : null;
}

function pathMatches(endpoint: AllowedEndpoint, segments: string[], query: string[]): boolean {
  const pattern = patternSegments(endpoint);
  return (
    pattern.length === segments.length &&
    pattern.every((segment, index) => segmentAccepts(segment, segments[index])) &&
    query.every((name) => endpoint.query.includes(name))
  );
}

function namedInPath(endpoint: AllowedEndpoint, segments: string[]): EndpointResource {
  const named: Partial<Record<EndpointResourceName, string>> = {};
  patternSegments(endpoint).forEach((pattern, index) => {
    if (pattern.is === "parameter") named[pattern.name] = segments[index];
  });
  return named;
}

const jsonSchema = z.json();

function hasKeysEqualIgnoringCase(value: z.infer<typeof jsonSchema>): boolean {
  if (Array.isArray(value)) return value.some(hasKeysEqualIgnoringCase);
  if (value === null || typeof value !== "object") return false;
  const keys = Object.keys(value).map((key) => key.toLowerCase());
  return new Set(keys).size !== keys.length || Object.values(value).some(hasKeysEqualIgnoringCase);
}

function namedInBody(rule: z.ZodType<EndpointResource>, body: string): EndpointResource | null {
  let parsed: z.infer<typeof jsonSchema>;
  try {
    parsed = jsonSchema.parse(JSON.parse(body));
  } catch {
    return null;
  }
  if (JSON.stringify(parsed) !== body || hasKeysEqualIgnoringCase(parsed)) return null;
  const named = rule.safeParse(parsed);
  return named.success ? named.data : null;
}

export function matchEndpoint(request: ProviderRequest): MatchResult {
  const provider = providerSchema.safeParse(request.provider);
  if (!provider.success) return { allowed: false, code: "provider_not_allowed" };
  const declared = PROVIDER_DECLARATIONS[provider.data];

  const cluster = deployment.allowedClusters.find((name) => name === request.cluster);
  if (cluster === undefined) return { allowed: false, code: "cluster_not_allowed" };
  const host = declared.hosts[cluster];
  if (host === null) return { allowed: false, code: "cluster_not_allowed" };

  const queryStart = request.path.indexOf("?");
  const segments = pathSegments(
    queryStart === -1 ? request.path : request.path.slice(0, queryStart)
  );
  const query = queryStart === -1 ? [] : queryNames(request.path.slice(queryStart + 1));
  if (segments === null || query === null) return { allowed: false, code: "endpoint_not_allowed" };

  const candidates = declared.endpoints.filter(
    (endpoint) => endpoint.method === request.method && pathMatches(endpoint, segments, query)
  );
  if (candidates.length === 0) return { allowed: false, code: "endpoint_not_allowed" };

  for (const endpoint of candidates) {
    if (
      endpoint === listTransferIntents &&
      !/^\/v1\/intents\?intent_type=(?:TRANSFER|RPC)&resource_id=[A-Za-z0-9_-]{1,255}(?:&cursor=[A-Za-z0-9._~%+-]+)?$/.test(
        request.path
      )
    )
      continue;
    if (
      endpoint === readTransferAction &&
      !/^\/v1\/actions\?reference_id=[A-Za-z0-9_-]{1,255}&include=steps$/.test(request.path)
    )
      continue;
    if (
      (endpoint === rejectTransferIntent || endpoint.method === "GET") &&
      request.body !== "" &&
      provider.data === "privy"
    )
      continue;
    const inBody = endpoint.body === undefined ? {} : namedInBody(endpoint.body, request.body);
    if (inBody === null) continue;
    const matched = {
      allowed: true,
      provider: provider.data,
      cluster,
      host,
      endpoint,
    } as const;
    const resource = { ...namedInPath(endpoint, segments), ...inBody };
    return { ...matched, ...matchResource(endpoint, resource) };
  }
  return { allowed: false, code: "body_not_allowed" };
}

function matchResource(endpoint: AllowedEndpoint, resource: EndpointResource): MatchedResource {
  // Narrow the already matched path at the boundary. Forwarders never handle optional IDs.
  if (
    endpoint === createTransferIntent ||
    endpoint === createRpcIntent ||
    endpoint === signTransaction
  )
    return {
      operation: endpoint === signTransaction ? "direct_sign" : "create_intent",
      resource: z.object({ wallet: z.string() }).parse(resource),
    };
  if (endpoint === readTransferIntent || endpoint === rejectTransferIntent)
    return {
      operation: endpoint === readTransferIntent ? "read_intent" : "reject_intent",
      resource: z.object({ transaction: z.string() }).parse(resource),
    };
  return { operation: "forward", resource };
}

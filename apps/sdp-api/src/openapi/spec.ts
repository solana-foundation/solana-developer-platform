import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import {
  ACTION_MODULE_NAMES,
  type ActionModule,
  type ActionVerb,
  API_KEY_GRANTABLE_ACTIONS,
  actionsInModule,
  actionVerbOf,
} from "@sdp/types/actions";
import {
  CUSTODY_MODES,
  CUSTODY_PROVIDERS,
  type CustodyMode,
  type CustodyProvider,
  type ManagedCustodyProvider,
  type WalletCreateDedupe,
  walletCreateDedupe,
} from "@sdp/types/custody";
import { RAMP_PROVIDERS, type RampProviderId } from "@sdp/types/provider-access";
import {
  isCustodyProviderInReleaseChannel,
  resolveSdpReleaseChannel,
  SDP_MODULES,
  SDP_RELEASE_CHANNELS,
  type SdpModule,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import {
  DEFAULT_SDP_API_URL,
  resolveSdpDeploymentUrls,
  type SdpDeploymentUrls,
} from "@sdp/types/site";
import type { OpenAPIObject, ReferenceObject, SchemaObject } from "openapi3-ts/oas30";
import { z } from "zod";
import {
  ANONYMOUS_MAX_REQUESTS,
  API_KEY_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "@/middleware/rate-limit";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import { routeActionKey } from "@/routes/route-actions";
import { routeOwnerOf } from "@/routes/route-modules";
import type { Env } from "@/types/env";
import { registerAdminPaths } from "./paths/admin";
import { registerApiKeyPaths } from "./paths/api-keys";
import { registerAssetProfilePaths } from "./paths/asset-profiles";
import { registerCounterpartyPaths } from "./paths/counterparties";
import { registerCustodyAdministrationPaths, registerCustodyPaths } from "./paths/custody";
import { registerDvpPaths } from "./paths/dvp";
import { registerEarnPaths, registerPublicEarnPaths } from "./paths/earn";
import { registerHealthPaths } from "./paths/health";
import { registerIntegrationPaths } from "./paths/integrations";
import { registerIssuancePaths } from "./paths/issuance";
import { registerMemberPaths } from "./paths/members";
import { registerOnboardingPaths } from "./paths/onboarding";
import { registerOperationsPaths } from "./paths/operations";
import { registerOrganizationPaths } from "./paths/organizations";
import { registerPaymentsPaths } from "./paths/payments";
import { registerProjectAdministrationPaths, registerProjectPaths } from "./paths/projects";
import { registerTransactionsPaths } from "./paths/transactions";
import {
  isValuePublished,
  pruneUnpublishedValues,
  publishedModules,
} from "./release-channel-values";
import { registerResponseHeaders } from "./response-headers";
import routeActionsJson from "./route-actions.generated.json";

const EARN_TAG_DESCRIPTION =
  "Find yield strategies, read positions and track deposits and withdrawals.";

const OPENAPI_TAG = {
  HEALTH: { name: "Health", description: "Service health and readiness endpoints." },
  ORGANIZATIONS: { name: "Organizations", description: "Organization provisioning and settings." },
  API_KEYS: { name: "API Keys", description: "API key management endpoints." },
  MEMBERS: { name: "Members", description: "Organization membership invitations and roles." },
  WALLETS: {
    name: "Wallets",
    description: "Custody wallet creation, reads, updates and signer checks.",
  },
  PROJECTS: {
    name: "Projects",
    description: "Dashboard projects, their members, keys and provider availability.",
  },
  INTEGRATIONS: {
    name: "Integrations",
    description: "The providers you can use and how each is set up.",
  },
  ISSUANCE: {
    name: "Issuance",
    description: "Token issuance, allowlists, and lifecycle operations.",
  },
  PAYMENTS: {
    name: "Payments",
    description: "Wallet balances, transfers, and payment flows.",
  },
  COUNTERPARTIES: {
    name: "Counterparties",
    description: "Save and reuse payment details for people and businesses.",
  },
  ASSET_PROFILES: {
    name: "Asset Profiles",
    description: "Issued-asset identity and metadata profiles, plus the public token metadata URI.",
  },
  // NOTE: tag descriptions land UNQUOTED in generated MDX frontmatter
  // (sdp-docs generate-api-docs.mjs), so a colon here breaks that YAML.
  PUBLIC_EARN: {
    name: "Earn",
    description: EARN_TAG_DESCRIPTION,
  },
  DVP: {
    name: "DvP",
    description:
      "Atomic delivery-versus-payment trades. Internal while the swap program is devnet-only and the family is feature-flagged off.",
  },
  EARN: {
    name: "Earn",
    description: EARN_TAG_DESCRIPTION,
  },
  ADMIN: { name: "Admin", description: "Administrative allowlist management." },
  ONBOARDING: { name: "Onboarding", description: "Clerk organization sync status." },
} as const;

export type PublicOpenApiDocumentOptions = {
  /**
   * The deployment's release channel. The document publishes only routes whose
   * module runs in it, so a deployment never documents a route it refuses with
   * 403: production (`stable`) documents less than dev (`experimental`).
   */
  releaseChannel: SdpReleaseChannel;
  /**
   * The configured public origin is the default server. Without one, local
   * development keeps localhost first and production as an alternative.
   */
  apiOrigin?: string;
  /** Resolved once for both the document and AI discovery. */
  urls?: SdpDeploymentUrls;
};

/**
 * Drops every route whose owning module (routes/route-modules.ts) is outside the
 * release channel. A public route with no owner throws, so a new family cannot
 * reach the public document without being filed under a module first.
 */
function keepRoutesInReleaseChannel(registry: OpenAPIRegistry, releaseChannel: SdpReleaseChannel) {
  const modules: readonly string[] = SDP_RELEASE_CHANNELS[releaseChannel];
  return registry.definitions.filter((definition) => {
    if (definition.type !== "route") return true;
    const owner = routeOwnerOf(definition.route.path);
    if (owner === undefined) {
      throw new Error(
        `Public OpenAPI path ${definition.route.path} has no owning module in routes/route-modules.ts`
      );
    }
    return owner === "core" || modules.includes(owner);
  });
}

/** The public tags that at least one published operation uses, in declared order. */
function usedTags(document: OpenAPIObject, tags: readonly { name: string }[]) {
  const used = new Set(
    Object.values(document.paths ?? {}).flatMap((item) =>
      Object.values(item ?? {}).flatMap((operation) =>
        typeof operation === "object" && operation !== null && "tags" in operation
          ? ((operation as { tags?: string[] }).tags ?? [])
          : []
      )
    )
  );
  return tags.filter((tag) => used.has(tag.name));
}

const PUBLIC_OPENAPI_TAGS = [
  OPENAPI_TAG.HEALTH,
  OPENAPI_TAG.WALLETS,
  OPENAPI_TAG.INTEGRATIONS,
  OPENAPI_TAG.ISSUANCE,
  OPENAPI_TAG.PAYMENTS,
  OPENAPI_TAG.COUNTERPARTIES,
  OPENAPI_TAG.ASSET_PROFILES,
  OPENAPI_TAG.PUBLIC_EARN,
];

const OPENAPI_TAGS = [
  OPENAPI_TAG.HEALTH,
  OPENAPI_TAG.ORGANIZATIONS,
  OPENAPI_TAG.API_KEYS,
  OPENAPI_TAG.MEMBERS,
  OPENAPI_TAG.WALLETS,
  OPENAPI_TAG.PROJECTS,
  OPENAPI_TAG.INTEGRATIONS,
  OPENAPI_TAG.ISSUANCE,
  OPENAPI_TAG.PAYMENTS,
  OPENAPI_TAG.COUNTERPARTIES,
  OPENAPI_TAG.ASSET_PROFILES,
  OPENAPI_TAG.EARN,
  OPENAPI_TAG.DVP,
  OPENAPI_TAG.ADMIN,
  OPENAPI_TAG.ONBOARDING,
];

function registerApiKeyAuth(registry: OpenAPIRegistry) {
  registry.registerComponent("securitySchemes", "apiKeyAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "API Key",
    description:
      "Use Authorization: Bearer sf_<key id>_<secret><checksum>. The Bearer scheme is case-insensitive. The API key is case-sensitive.",
  });
}

function registerInternalSecuritySchemes(registry: OpenAPIRegistry) {
  registry.registerComponent("securitySchemes", "clerkBearerAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description:
      "Clerk JWT for dashboard authentication. The Bearer scheme is case-insensitive. The token is case-sensitive.",
  });

  registry.registerComponent("securitySchemes", "adminKey", {
    type: "apiKey",
    in: "header",
    name: "X-Admin-Key",
    description: "Admin key for internal allowlist management.",
  });
}

// Key, member, organization and project administration answer a signed-in
// person only (HOO-2099), so the public document, which an API key calls, omits them.
function registerPublicPaths(registry: OpenAPIRegistry) {
  registerHealthPaths(registry);
  registerCustodyPaths(registry);
  registerPublicEarnPaths(registry);
  registerOperationsPaths(registry, true);
  registerIntegrationPaths(registry);
  registerIssuancePaths(registry);
  registerPaymentsPaths(registry);
  registerTransactionsPaths(registry, true);
  registerCounterpartyPaths(registry);
  registerAssetProfilePaths(registry);
}

function registerAllPaths(registry: OpenAPIRegistry) {
  registerHealthPaths(registry);
  registerOrganizationPaths(registry);
  registerApiKeyPaths(registry);
  registerMemberPaths(registry);
  registerCustodyAdministrationPaths(registry);
  registerCustodyPaths(registry);
  registerEarnPaths(registry);
  registerOperationsPaths(registry);
  registerDvpPaths(registry);
  registerProjectPaths(registry);
  registerIntegrationPaths(registry);
  registerProjectAdministrationPaths(registry);
  registerIssuancePaths(registry);
  registerPaymentsPaths(registry);
  registerTransactionsPaths(registry);
  registerCounterpartyPaths(registry);
  registerAssetProfilePaths(registry);
  registerAdminPaths(registry);
  registerOnboardingPaths(registry);
}

const HTTP_METHODS = ["get", "put", "post", "delete", "patch"] as const;

/**
 * Each route's declared action, generated from the app by
 * `pnpm -C apps/sdp-api route-actions:generate` (route-actions.test.ts fails
 * when it drifts). Read from the file, not the app, so the document never
 * imports what mounts it.
 */
const ROUTE_ACTIONS: Readonly<Record<string, string | undefined>> = z
  .record(z.string(), z.string())
  .parse(routeActionsJson);

/**
 * Names each operation's action in its 403, read from the route's own
 * `requireAction` declaration, so the reference can never say a different
 * action than the route enforces. An operation that documents no 403 gets one
 * with the shape of its 401.
 */
function describeActionRefusals(document: OpenAPIObject): void {
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!operation) continue;
      const action = ROUTE_ACTIONS[routeActionKey(method, path)];
      if (!action) continue;
      const documented = operation.responses["403"];
      const existing = documented ?? operation.responses["401"];
      const requirement = `Forbidden. Requires the \`${action}\` action. For \`INSUFFICIENT_PERMISSIONS\`, check \`error.details.action\`.`;
      // A route that documents its own 403 reasons (anything but the generic
      // "Error" from errorResponses) keeps them after the action requirement.
      const ownReasons =
        documented && "description" in documented && documented.description !== "Error"
          ? documented.description
          : null;
      operation.responses["403"] = {
        ...existing,
        description: ownReasons ? `${requirement}\n\n${ownReasons}` : requirement,
      };
    }
  }
}

function serversFor(apiOrigin?: string) {
  const local = { url: "http://localhost:8787", description: "Local development" };
  const production = { url: DEFAULT_SDP_API_URL, description: "Production" };
  if (!apiOrigin) return [local, production];
  if (apiOrigin === local.url) return [local];
  return [
    apiOrigin === production.url ? production : { url: apiOrigin, description: "This deployment" },
    local,
  ];
}

// Zod emits a bare { nullable: true } for the null branch of a nullable
// union. In OpenAPI 3.0 it matches every value, so a valid action matches
// two branches of oneOf. Only null may match that branch.
function constrainNullBranches(schema: SchemaObject | ReferenceObject): void {
  if ("$ref" in schema) return;
  for (const branch of schema.oneOf ?? []) {
    if ("nullable" in branch && branch.nullable && Object.keys(branch).length === 1) {
      branch.type = "object";
      branch.enum = [null];
    }
  }
  for (const child of Object.values(schema.properties ?? {})) constrainNullBranches(child);
  if (schema.items) constrainNullBranches(schema.items);
}

function createDocument({
  publicOnly,
  releaseChannel,
  apiOrigin,
  urls: { docsUrl },
}: {
  publicOnly: boolean;
  releaseChannel?: SdpReleaseChannel;
  apiOrigin?: string;
  urls: SdpDeploymentUrls;
}): OpenAPIObject {
  const registry = new OpenAPIRegistry();

  registerApiKeyAuth(registry);

  if (publicOnly) {
    registerPublicPaths(registry);
  } else {
    registerInternalSecuritySchemes(registry);
    registerAllPaths(registry);
  }

  registerResponseHeaders(registry);
  const generator = new OpenApiGeneratorV3(
    releaseChannel === undefined
      ? registry.definitions
      : keepRoutesInReleaseChannel(registry, releaseChannel)
  );

  const document = generator.generateDocument({
    openapi: "3.0.3",
    info: {
      title: "Solana Developer Platform API",
      version: "0.1.0",
      description: publicOnly
        ? [
            "Public OpenAPI spec generated from supported API schemas and routes. API versioning is path-based: /v1 is the current contract, and breaking changes are introduced under a new path major (for example /v2). The OpenAPI info.version tracks spec/document revision for the current path contract.",
            "X-RateLimit-Limit, X-RateLimit-Remaining and X-RateLimit-Reset (Unix seconds) describe the API quota with the fewest requests left after this request. Ties favor the smaller limit. On a quota rejection they describe the quota that refused the request. Wait at least Retry-After seconds before retrying.",
            "The edge can reject requests before the API runs. A 403, 404 or 429 can arrive without JSON or X-Request-ID. Report X-Cloud-Trace-Id when available.",
            `For a 429, follow [Handling a 429](${docsUrl}/reference/conventions/rate-limits#handling-a-429) to decide which requests to pause and when to retry.`,
          ].join("\n\n")
        : "Production-only OpenAPI spec generated from API schemas and routes. API versioning is path-based: /v1 is the current contract, and breaking changes are introduced under a new path major (for example /v2). The OpenAPI info.version tracks spec/document revision for the current path contract.",
    },
    tags: publicOnly ? PUBLIC_OPENAPI_TAGS : OPENAPI_TAGS,
    servers: serversFor(apiOrigin),
  });
  for (const item of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!operation?.tags?.includes("Earn")) continue;
      for (const response of Object.values(operation.responses)) {
        if ("$ref" in response) continue;
        const schema = response.content?.["application/json"]?.schema;
        if (schema) constrainNullBranches(schema);
      }
    }
  }
  describeActionRefusals(document);
  if (!publicOnly || releaseChannel === undefined) {
    return document;
  }
  const published = pruneUnpublishedValues(document, releaseChannel);
  published.tags = usedTags(published, published.tags ?? []);
  return published;
}

export function createOpenApiDocument(): OpenAPIObject {
  return createDocument({ publicOnly: false, urls: resolveSdpDeploymentUrls({}) });
}

function configuredOrigin(value?: string): string | undefined {
  const configured = value?.trim();
  if (!configured) return undefined;
  try {
    const url = new URL(configured);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Both discovery routes use deployment configuration, never a request's Host header. */
export function publicDocumentOptions(
  env: Pick<Env, "PUBLIC_API_ORIGIN" | "FRONTEND_URL" | "SDP_RELEASE_CHANNEL">
) {
  const apiOrigin = configuredOrigin(env.PUBLIC_API_ORIGIN);
  const frontend = configuredOrigin(env.FRONTEND_URL);
  return {
    releaseChannel: resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL),
    apiOrigin,
    urls: resolveSdpDeploymentUrls({
      apiUrl: apiOrigin,
      docsUrl: frontend ? `${frontend}/docs` : undefined,
    }),
  };
}

export function createPublicOpenApiDocument(options: PublicOpenApiDocumentOptions): OpenAPIObject {
  return createDocument({
    ...options,
    publicOnly: true,
    urls: options.urls ?? resolveSdpDeploymentUrls({ apiUrl: options.apiOrigin }),
  });
}

/**
 * What a release channel's public surfaces may name, for consumers that cannot
 * load this package (the docs site's MDX pipeline): the modules and ramp
 * providers the public document publishes, the custody
 * providers it names (in any mode), the actions
 * an API key may be granted in it (per module, in registry order), the
 * full vocabularies to validate tags against, and the rate limits every
 * channel enforces (`middleware/rate-limit.ts`), so the docs never restate them.
 */
export type PublicSurfaceManifest = {
  releaseChannel: SdpReleaseChannel;
  modules: SdpModule[];
  rampProviders: RampProviderId[];
  custodyProviders: CustodyProvider[];
  /** The published custody providers whose BYOK (bring your own keys) setup this channel runs. */
  byokCustodyProviders: CustodyProvider[];
  /** The published custody provider and mode pairs whose wallet create dedupes on the request id. */
  walletCreateDedupe: {
    provider: ManagedCustodyProvider;
    mode: CustodyMode;
    window: WalletCreateDedupe;
  }[];
  grantableActions: { module: ActionModule; verbs: ActionVerb[] }[];
  allModules: SdpModule[];
  allRampProviders: RampProviderId[];
  rateLimits: {
    windowSeconds: number;
    perApiKey: number;
    unauthenticatedPerIp: number;
    metered: { operation: string; actorMax: number; orgMax: number }[];
  };
};

export function createPublicSurfaceManifest(
  releaseChannel: SdpReleaseChannel
): PublicSurfaceManifest {
  const modules = publishedModules(releaseChannel);
  const published = (value: string) => isValuePublished(value, modules, releaseChannel);
  return {
    releaseChannel,
    modules: SDP_MODULES.filter((module) => modules.has(module)),
    rampProviders: RAMP_PROVIDERS.filter(published),
    custodyProviders: CUSTODY_PROVIDERS.filter(published),
    byokCustodyProviders: CUSTODY_PROVIDERS.filter(
      (provider) =>
        published(provider) && isCustodyProviderInReleaseChannel(releaseChannel, provider, "byok")
    ),
    // Local signing is never published, so the rows name only Managed providers.
    walletCreateDedupe: CUSTODY_PROVIDERS.filter(
      (provider): provider is ManagedCustodyProvider => provider !== "local" && published(provider)
    ).flatMap((provider) =>
      CUSTODY_MODES.flatMap((mode) => {
        const window = walletCreateDedupe(provider, mode);
        return window !== null && isCustodyProviderInReleaseChannel(releaseChannel, provider, mode)
          ? [{ provider, mode, window }]
          : [];
      })
    ),
    grantableActions: ACTION_MODULE_NAMES.map((module) => ({
      module,
      verbs: actionsInModule(module)
        .filter((action) => API_KEY_GRANTABLE_ACTIONS.includes(action) && published(action))
        .map(actionVerbOf),
    })).filter(({ verbs }) => verbs.length > 0),
    allModules: [...SDP_MODULES],
    allRampProviders: [...RAMP_PROVIDERS],
    rateLimits: {
      windowSeconds: RATE_LIMIT_WINDOW_MS / 1000,
      perApiKey: API_KEY_MAX_REQUESTS,
      unauthenticatedPerIp: ANONYMOUS_MAX_REQUESTS,
      metered: modules.has("earn")
        ? Object.values(EARN_QUOTAS).map(({ operation, actorMax, orgMax }) => ({
            operation,
            actorMax,
            orgMax,
          }))
        : [],
    },
  };
}

import { readdirSync, readFileSync } from "node:fs";
import { CUSTODY_PROVIDER_CATALOG_BY_ID, CUSTODY_PROVIDERS } from "@sdp/types/custody";
import { EARN_SHELF_PROVIDERS, isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import {
  IDEMPOTENCY_REQUIRED_ROUTES,
  INTERNAL_IDEMPOTENCY_REQUIRED_ROUTES,
} from "@sdp/types/idempotency-required-routes";
import { RAMP_ONLY_TRANSFER_STATUSES } from "@sdp/types/payments";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { SDP_RELEASE_CHANNEL_NAMES, SDP_RELEASE_CHANNELS } from "@sdp/types/release-channels";
import type {
  OpenAPIObject,
  PathItemObject,
  ReferenceObject,
  ResponseObject,
} from "openapi3-ts/oas30";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ERROR_CODES } from "@/lib/errors";
import { invalidFields } from "@/lib/field-errors";
import {
  declaredIdempotency,
  declaredIdempotencyRecovery,
  declaresIdempotencyRerun,
} from "@/middleware/idempotency";
import {
  ANONYMOUS_MAX_REQUESTS,
  API_KEY_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "@/middleware/rate-limit";
import {
  earnDepositEligibilityQuerySchema,
  earnPositionParamsSchema,
} from "@/routes/earn/core/read-schemas";
import { operationIdParamsSchema } from "@/routes/operations/schemas";
import { routeOwnerOf } from "@/routes/route-modules";
import { stableMutatingRouteSteps } from "@/test/helpers/route-owners";
import {
  classifiedValues,
  hiddenValues,
  isValuePublished,
  publishedModules,
} from "./release-channel-values";
import {
  createOpenApiDocument,
  createPublicOpenApiDocument,
  createPublicSurfaceManifest,
} from "./spec";

const forbiddenResponseSchema = z.object({ description: z.string() });

/** The widest public document: every module's routes, as dev serves it. */
const EXPERIMENTAL = { releaseChannel: "experimental" } as const;

interface TestJsonSchema {
  anyOf?: TestJsonSchema[];
  enum?: unknown[];
  example?: unknown;
  items?: TestJsonSchema;
  not?: TestJsonSchema;
  nullable?: boolean;
  oneOf?: TestJsonSchema[];
  pattern?: string;
  properties?: Record<string, TestJsonSchema>;
  required?: string[];
  type?: string;
}

function getJsonSchema(value: unknown): TestJsonSchema {
  return (value as { content: Record<string, { schema: TestJsonSchema }> }).content[
    "application/json"
  ].schema;
}

function getWalletResponseSchema(value: unknown): TestJsonSchema {
  return getJsonSchema(value).properties?.data?.properties?.wallet ?? {};
}

function literalEarnPaths(source: string): string[] {
  return Array.from(new Set(source.match(/\/v1\/earn\/[A-Za-z0-9{}._/-]+/g) ?? []))
    .filter((path) => !path.endsWith("/"))
    .sort();
}

function getWalletListItemSchema(value: unknown): TestJsonSchema {
  return getJsonSchema(value).properties?.data?.properties?.wallets?.items ?? {};
}

const OPERATION_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "patch",
  "head",
  "options",
  "trace",
] as const;

const errorEnvelopeResponseSchema = z.object({
  content: z.object({
    "application/json": z.object({
      schema: z.object({
        properties: z.object({
          error: z.object({
            properties: z.object({ code: z.object({ enum: z.array(z.string()).optional() }) }),
          }),
        }),
      }),
    }),
  }),
});

/** The codes each operation's error envelope allows, one entry per error response. */
function errorEnvelopeCodes(doc: OpenAPIObject): { status: string; codes: string[] | undefined }[] {
  return Object.values(doc.paths)
    .flatMap((pathItem: PathItemObject) => OPERATION_METHODS.map((method) => pathItem[method]))
    .filter((operation) => operation !== undefined)
    .flatMap((operation) => Object.entries<ResponseObject | ReferenceObject>(operation.responses))
    .flatMap(([status, response]) => {
      const envelope = errorEnvelopeResponseSchema.safeParse(response);
      return envelope.success
        ? [
            {
              status,
              codes:
                envelope.data.content["application/json"].schema.properties.error.properties.code
                  .enum,
            },
          ]
        : [];
    });
}

describe("OpenAPI response headers", () => {
  it.each(SDP_RELEASE_CHANNEL_NAMES)("documents middleware responses on %s", (releaseChannel) => {
    const doc = createPublicOpenApiDocument({ releaseChannel });
    const headers = doc.components?.headers;
    expect(headers?.["Idempotent-Replayed"]).toMatchObject({
      schema: { type: "boolean", enum: [true] },
    });
    expect(headers?.["Retry-After"]).toMatchObject({
      schema: { type: "integer", minimum: 1 },
      description: expect.stringContaining("seconds"),
    });
    expect(headers?.["X-RateLimit-Reset"]).toMatchObject({
      schema: { type: "integer", format: "int64" },
      description: expect.stringContaining("Unix seconds"),
    });
    expect(headers?.["X-RateLimit-Limit"]).toMatchObject({ schema: { type: "integer" } });
    expect(headers?.["X-RateLimit-Remaining"]).toMatchObject({
      schema: { type: "integer", minimum: 0 },
    });
    expect(doc.paths["/v1/wallets"].post?.responses["201"]).toHaveProperty(
      "headers.Idempotent-Replayed"
    );
    expect(doc.paths["/v1/wallets"].post?.responses["409"]).toHaveProperty("headers.Retry-After");

    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of OPERATION_METHODS) {
        const operation = item[method];
        if (!operation) continue;
        const metered = !path.startsWith("/health") && !path.endsWith("/metadata.json");
        const responses = operation.responses;
        if (metered) {
          expect(responses, path).toHaveProperty("429");
          expect(responses, path).toHaveProperty("503");
        }
        for (const [status, response] of Object.entries<ResponseObject | ReferenceObject>(
          responses
        )) {
          if ("$ref" in response) throw new Error(`Unexpected response reference at ${path}`);
          const names = Object.keys(response.headers ?? {});
          const where = `${method} ${path} ${status}`;
          if (!metered) {
            expect(names, where).toEqual([]);
            continue;
          }
          for (const name of ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"]) {
            expect(response.headers?.[name], where).toEqual({
              $ref: `#/components/headers/${name}`,
            });
          }
          if (status === "429" || status === "503") {
            expect(names, where).toContain("Retry-After");
          }
          // Neither a read nor a refused oversized body has a stored answer to replay.
          if (method === "get" || status === "413") {
            expect(names, where).not.toContain("Idempotent-Replayed");
          }
        }
      }
    }
  });

  it("excludes key mismatches from replay while preserving stored signing refusals", () => {
    const { paths } = createPublicOpenApiDocument({ releaseChannel: "stable" });
    const update = paths["/v1/wallets/{walletId}"].patch?.responses;
    expect(update?.["422"]).toBeDefined();
    expect(update?.["422"]).not.toHaveProperty("headers.Idempotent-Replayed");
    expect(update?.["200"]).toHaveProperty("headers.Idempotent-Replayed");
    expect(paths["/v1/payments/transfers/execute"].post?.responses["422"]).toHaveProperty(
      "headers.Idempotent-Replayed"
    );
  });

  it("distinguishes stored answers, record recovery, in-flight keys and rerunnable failures", () => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    const replay = { "Idempotent-Replayed": { $ref: "#/components/headers/Idempotent-Replayed" } };
    const retry = { "Retry-After": { $ref: "#/components/headers/Retry-After" } };
    const deposit = paths["/v1/earn/deposit"].post?.responses;
    for (const status of ["200", "202", "503"]) {
      expect(deposit?.[status]).toMatchObject({ headers: replay });
    }
    expect(deposit?.["409"]).toMatchObject({ headers: retry });
    expect(deposit?.["409"]).not.toHaveProperty("headers.Idempotent-Replayed");
    expect(deposit?.["202"]).not.toHaveProperty("headers.Retry-After");
    const transfer = paths["/v1/payments/transfers/execute"].post?.responses;
    expect(transfer?.["400"]).toMatchObject({ headers: replay });
    expect(transfer?.["503"]).toMatchObject({ headers: { ...retry, ...replay } });
    // Batch retries recover a successful response containing the batch's current state.
    const batch = paths["/v1/payments/transfer-batches/execute"].post?.responses;
    expect(batch?.["503"]).toMatchObject({ headers: retry });
    expect(batch?.["503"]).not.toHaveProperty("headers.Idempotent-Replayed");
    const archive = paths["/v1/counterparties/{counterpartyId}"].delete?.responses;
    expect(archive?.["204"]).toMatchObject({ headers: replay });
    expect(archive?.["403"]).not.toHaveProperty("headers.Idempotent-Replayed");
    expect(archive?.["500"]).toMatchObject({ headers: replay });
    // Issuance reads the key itself, outside idempotent().
    const deploy = paths["/v1/issuance/tokens/{tokenId}/deploy/execute"].post?.responses;
    expect(deploy?.["200"]).not.toHaveProperty("headers.Idempotent-Replayed");
    expect(deploy?.["409"]).not.toHaveProperty("headers.Retry-After");
  });
});

describe("OpenAPI spec", () => {
  it("keeps every endpoint description to one short paragraph", () => {
    const documents = [
      createOpenApiDocument(),
      ...SDP_RELEASE_CHANNEL_NAMES.map((releaseChannel) =>
        createPublicOpenApiDocument({ releaseChannel })
      ),
    ];
    for (const document of documents) {
      for (const [path, item] of Object.entries(document.paths)) {
        for (const method of OPERATION_METHODS) {
          const operation = item[method];
          if (!operation) continue;
          const route = `${method.toUpperCase()} ${path}`;
          expect([...(operation.summary ?? "")].length, route).toBeLessThanOrEqual(70);
          const description = operation.description ?? "";
          expect(description.trim(), route).not.toBe("");
          expect(description, route).not.toMatch(/[\r\n]/);
          expect([...description].length, route).toBeLessThanOrEqual(240);
        }
      }
    }
  });

  it("keeps the dashboard's project header out of every documented operation", () => {
    for (const doc of [createOpenApiDocument(), createPublicOpenApiDocument(EXPERIMENTAL)]) {
      const headers = Object.values(doc.paths)
        .flatMap((pathItem: PathItemObject) =>
          OPERATION_METHODS.map((method) => pathItem[method]?.parameters)
        )
        .filter((parameters) => parameters !== undefined)
        .flat()
        .flatMap((parameter) =>
          "in" in parameter && parameter.in === "header" ? [parameter.name] : []
        );
      // Idempotency-Key proves the header parameters were read at all.
      expect(headers).toContain("Idempotency-Key");
      expect(headers).not.toContain("x-project-id");
    }
  });

  it("keeps a route's own 403 reasons after its action requirement", () => {
    const forbidden = forbiddenResponseSchema.parse(
      createOpenApiDocument().paths?.["/v1/wallets"]?.post?.responses?.["403"]
    );
    expect(forbidden.description).toContain("Requires the `wallets.manage` action");
    expect(forbidden.description).toContain("custody_mode_not_allowed");
  });

  it("gives a route without its own 403 reasons the action requirement alone", () => {
    const forbidden = forbiddenResponseSchema.parse(
      createOpenApiDocument().paths?.["/v1/payments/transfers"]?.get?.responses?.["403"]
    );
    expect(forbidden.description).toMatch(/^Forbidden\. Requires the `transfers\.read` action/);
    expect(forbidden.description).not.toContain("\n\nError");
  });

  // Keys are credentials, not administrators (HOO-2099): key, member, project
  // and organization administration answer a signed-in person only.
  it("documents administration as Clerk-session only and keeps it out of the public document", () => {
    const doc = createOpenApiDocument();
    const publicDocument = createPublicOpenApiDocument(EXPERIMENTAL);
    for (const [path, method] of [
      ["/v1/api-keys", "get"],
      ["/v1/api-keys", "post"],
      ["/v1/api-keys/{keyId}", "get"],
      ["/v1/api-keys/{keyId}", "patch"],
      ["/v1/api-keys/{keyId}", "delete"],
      ["/v1/api-keys/{keyId}/rotate", "post"],
      ["/v1/projects", "get"],
      ["/v1/projects/{projectId}", "get"],
      ["/v1/projects/{projectId}/api-keys", "get"],
      ["/v1/projects/{projectId}/api-keys", "post"],
      ["/v1/projects/{projectId}/members", "get"],
      ["/v1/members", "get"],
      ["/v1/members/me", "get"],
      ["/v1/members/me", "delete"],
      ["/v1/members/invitations", "post"],
      ["/v1/members/invitations/{invitationId}", "delete"],
      ["/v1/members/{memberId}", "patch"],
      ["/v1/members/{memberId}", "delete"],
      ["/v1/organizations/{orgId}", "patch"],
      ["/v1/organizations", "post"],
    ] as const) {
      expect(doc.paths?.[path]?.[method]?.security, `${method} ${path}`).toEqual([
        { clerkBearerAuth: [] },
      ]);
      expect(publicDocument.paths?.[path]?.[method], `${method} ${path}`).toBeUndefined();
    }
  });

  it("documents exact signer-check runtime failures and requires its Provider-ID request", () => {
    const operation = createPublicOpenApiDocument({ releaseChannel: "stable" }).paths?.[
      "/v1/wallets/signer-check"
    ]?.post;
    expect(operation?.responses).toHaveProperty("403");
    expect(operation?.responses).toHaveProperty("404");
    expect(operation?.responses).toHaveProperty("409");
    const request = getJsonSchema(operation?.requestBody);
    expect(request.properties).toEqual({ walletId: expect.any(Object) });
    // A wallet scope has no default signing wallet, so the request names one.
    expect(request.required).toEqual(["walletId"]);
  });

  it("documents path-based versioning policy", () => {
    const doc = createOpenApiDocument();

    expect(doc.info.version).toBe("0.1.0");
    expect(doc.info.description).toContain("API versioning is path-based");
    expect(doc.info.description).toContain("/v1");
  });

  it("documents token supply refresh endpoint", () => {
    const doc = createOpenApiDocument();

    const refreshPath = doc.paths?.["/v1/issuance/tokens/{tokenId}/supply/refresh"]?.post;
    expect(refreshPath).toBeDefined();
    expect(refreshPath?.operationId).toBe("refreshTokenSupply");
  });

  it.each(["experimental", "beta", "stable"] as const)(
    "%s publishes Earn through the normal module release-channel rules",
    (releaseChannel) => {
      const document = createPublicOpenApiDocument({ releaseChannel });
      const manifest = createPublicSurfaceManifest(releaseChannel);
      const paths = Object.entries(document.paths).flatMap(([path, item]) =>
        path.startsWith("/v1/earn") || path.startsWith("/v1/operations")
          ? OPERATION_METHODS.filter((method) => item[method]).map(
              (method) => `${method.toUpperCase()} ${path}`
            )
          : []
      );
      const published = releaseChannel !== "stable";
      expect(paths.sort()).toEqual(
        published
          ? [
              "GET /v1/earn/discovery",
              "GET /v1/earn/positions",
              "GET /v1/earn/positions/{positionId}",
              "POST /v1/earn/deposit",
              "POST /v1/earn/withdraw",
              "GET /v1/operations",
              "GET /v1/operations/{operationId}",
              "POST /v1/operations/{operationId}/submit",
              "POST /v1/operations/{operationId}/refresh",
              "POST /v1/operations/{operationId}/cancel",
            ].sort()
          : []
      );
      expect(manifest.modules.includes("earn")).toBe(published);
      expect(manifest.grantableActions.some(({ module }) => module === "earn")).toBe(published);
      for (const [path, item] of Object.entries(document.paths)) {
        if (!path.startsWith("/v1/earn") && !path.startsWith("/v1/operations")) continue;
        for (const method of OPERATION_METHODS) {
          if (item[method]) expect(item[method]?.security).toEqual([{ apiKeyAuth: [] }]);
        }
      }
    }
  );

  it("documents core Earn actions, position detail, eligibility and the shared lifecycle", () => {
    const internal = createOpenApiDocument();
    const operations = Object.entries(internal.paths)
      .filter(([path]) => path.startsWith("/v1/earn") || path.startsWith("/v1/operations"))
      .flatMap(([path, item]) =>
        OPERATION_METHODS.filter((method) => item[method]).map(
          (method) => `${method.toUpperCase()} ${path}`
        )
      )
      .sort();
    expect(operations).toEqual(
      [
        "PUT /v1/earn/customer-reference",
        "GET /v1/earn/customer-totals",
        "GET /v1/earn/customers",
        "GET /v1/earn/deposit-eligibility",
        "GET /v1/earn/discovery",
        "GET /v1/earn/positions",
        "GET /v1/earn/positions/{positionId}",
        "POST /v1/earn/deposit",
        "POST /v1/earn/withdraw",
        "GET /v1/earn/onboarding/wisdomtree/forms/{entityType}",
        "GET /v1/earn/onboarding/wisdomtree/{counterpartyId}",
        "POST /v1/earn/onboarding/wisdomtree/{counterpartyId}",
        "POST /v1/earn/onboarding/wisdomtree/{counterpartyId}/documents",
        "POST /v1/earn/onboarding/wisdomtree/{counterpartyId}/corrections/{reasonId}",
        "POST /v1/earn/onboarding/wisdomtree/{counterpartyId}/wallets",
        "GET /v1/operations",
        "GET /v1/operations/{operationId}",
        "POST /v1/operations/{operationId}/submit",
        "POST /v1/operations/{operationId}/refresh",
        "POST /v1/operations/{operationId}/cancel",
      ].sort()
    );
    for (const [path, item] of Object.entries(internal.paths)) {
      if (!path.startsWith("/v1/earn") && !path.startsWith("/v1/operations")) continue;
      for (const method of OPERATION_METHODS) {
        if (!item[method]) continue;
        expect(item[method]?.security, `${method} ${path}`).toEqual(
          path.startsWith("/v1/earn/customer")
            ? [{ clerkBearerAuth: [] }]
            : [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }]
        );
      }
    }
  });

  it("limits the null branch of nextAction to null on both operation reads", () => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    const detail = getJsonSchema(paths["/v1/operations/{operationId}"].get?.responses[200]);
    const list = getJsonSchema(paths["/v1/operations"].get?.responses[200]);
    for (const operation of [
      detail.properties?.data?.properties?.operation,
      list.properties?.data?.properties?.operations?.items,
    ]) {
      const branches = operation?.properties?.nextAction?.oneOf;
      expect(branches).not.toContainEqual({ nullable: true });
      expect(branches).toContainEqual({ type: "object", nullable: true, enum: [null] });
    }
  });

  it("publishes usable decimal and exponent patterns for vault percentages", () => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    const page = getJsonSchema(paths["/v1/earn/discovery"].get?.responses[200]);
    const composition =
      page.properties?.data?.properties?.strategies?.items?.properties?.composition?.properties;
    for (const pattern of [
      composition?.allocations?.items?.properties?.actualPct?.pattern,
      composition?.unallocated?.properties?.pct?.pattern,
    ]) {
      if (!pattern) throw new Error("Missing percentage pattern");
      const percentage = new RegExp(pattern);
      for (const value of ["0", "90.25", "1e-5", "1E-5"]) expect(value).toMatch(percentage);
      expect("10%").not.toMatch(percentage);
    }
  });

  it("uses the actual ID length errors in Earn examples", () => {
    const { paths } = createOpenApiDocument();
    for (const [path, schema, input] of [
      [
        "/v1/earn/positions/{positionId}",
        earnPositionParamsSchema,
        { positionId: "p".repeat(1025) },
      ],
      ["/v1/operations/{operationId}", operationIdParamsSchema, { operationId: "o".repeat(257) }],
      [
        "/v1/earn/deposit-eligibility",
        earnDepositEligibilityQuerySchema,
        { strategyId: "strategy", walletId: "w".repeat(129) },
      ],
    ] as const) {
      const parsed = schema.safeParse(input);
      if (parsed.success) throw new Error(`Expected an oversized ID for ${path}`);
      const { code, message, details } = invalidFields(parsed.error);
      const response = paths[path].get?.responses["400"];
      expect(getJsonSchema(response).example, path).toMatchObject({
        error: { code, message, details },
      });
    }
  });

  it("includes preparation refusal examples alongside the Earn field error schema", () => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    for (const [path, action, reason] of [
      ["/v1/earn/deposit", "deposit", "insufficient_token_balance"],
      ["/v1/earn/withdraw", "withdrawal", "withdrawal_limit_exceeded"],
    ] as const) {
      const response = paths[path].post?.responses["400"];
      expect(response).toMatchObject({
        content: {
          "application/json": {
            examples: {
              balance: { value: { error: { details: { reason } } } },
              fees: {
                value: {
                  error: {
                    message: `Vault ${action} simulation failed: the wallet holds no SOL, so it cannot pay the network fee. Send SOL to the wallet and retry.`,
                    details: {
                      reason: "insufficient_sol",
                      payer: "owner",
                      simulation: '"AccountNotFound"',
                    },
                  },
                },
              },
            },
          },
        },
      });
    }
  });

  it("documents field errors across public Earn reads, preparations and operations", () => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    for (const [path, item] of Object.entries(paths)) {
      for (const method of OPERATION_METHODS) {
        const operation = item[method];
        if (!operation?.tags?.includes("Earn")) continue;
        const schema = getJsonSchema(operation.responses["400"]);
        const error = schema.properties?.error;
        const field = error?.properties?.details?.properties?.errors?.items;
        expect(field?.required, path).toEqual(["path", "reason", "message"]);
        expect(schema.example, path).toMatchObject({
          error: {
            code: "BAD_REQUEST",
            details: {
              errors: [
                {
                  path: expect.any(String),
                  reason: expect.any(String),
                  message: expect.any(String),
                },
              ],
            },
          },
        });
        expect(field?.properties?.reason?.enum, path).toEqual(
          expect.arrayContaining(["invalid_address", "invalid_signing_address"])
        );
      }
    }
  });

  it.each(["index", "api-overview"])("lists every public Earn operation on %s", (page) => {
    const { paths } = createPublicOpenApiDocument(EXPERIMENTAL);
    const routes = Object.entries(paths).flatMap(([path, item]) =>
      OPERATION_METHODS.filter((method) => item[method]?.tags?.includes("Earn")).map(
        (method) => `${method.toUpperCase()} ${path}`
      )
    );
    const source = readFileSync(
      new URL(`../../../sdp-docs/content/docs/earn/${page}.mdx`, import.meta.url),
      "utf8"
    );
    const documented = Array.from(
      source.matchAll(/^\| \[`([A-Z]+ \/v1\/[^`]+)`\]/gm),
      ([, route]) => route
    );
    expect(documented.sort()).toEqual(routes.sort());
  });

  it("keeps authored Earn guides aligned with the current core contract", () => {
    const internal = createOpenApiDocument();
    const directories = [
      new URL("../../../sdp-docs/content/docs/earn/", import.meta.url),
      new URL("../../../sdp-docs/content/unpublished/earn/", import.meta.url),
    ];
    const sources = directories.flatMap((directory) =>
      readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".mdx"))
        .map((file) => readFileSync(new URL(file, directory), "utf8"))
    );
    sources.push(
      readFileSync(
        new URL("../../../sdp-docs/content/docs/guides/embedded-yield.mdx", import.meta.url),
        "utf8"
      )
    );
    const paths = literalEarnPaths(sources.join("\n"));
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v1/earn/discovery",
        "/v1/earn/positions",
        "/v1/earn/deposit",
        "/v1/earn/withdraw",
      ])
    );
    for (const path of paths) {
      expect(internal.paths[path], `Missing internal OpenAPI path: ${path}`).toBeDefined();
    }
  });

  it("documents allowlist search/label filters and the labels endpoint", () => {
    const doc = createOpenApiDocument();

    const listPath = doc.paths?.["/v1/issuance/tokens/{tokenId}/control-list"]?.get;
    const queryParamNames = listPath?.parameters
      ?.filter((parameter) => "in" in parameter && parameter.in === "query")
      .map((parameter) => ("name" in parameter ? parameter.name : undefined));
    expect(queryParamNames).toEqual(expect.arrayContaining(["search", "label"]));

    const labelsPath = doc.paths?.["/v1/issuance/tokens/{tokenId}/control-list/labels"]?.get;
    expect(labelsPath).toBeDefined();
    expect(labelsPath?.operationId).toBe("listTokenAllowlistLabels");
  });

  it("documents the token list search/filter/sort params and the facets endpoint", () => {
    const doc = createOpenApiDocument();

    const listPath = doc.paths?.["/v1/issuance/tokens"]?.get;
    const queryParamNames = listPath?.parameters
      ?.filter((parameter) => "in" in parameter && parameter.in === "query")
      .map((parameter) => ("name" in parameter ? parameter.name : undefined));
    expect(queryParamNames).toEqual(
      expect.arrayContaining([
        "search",
        "status",
        "deploymentStatus",
        "template",
        "createdAfter",
        "createdBefore",
        "sortBy",
        "sortDirection",
        "page",
        "pageSize",
      ])
    );
    // Invalid query params are rejected, so 400 has to be a documented outcome.
    expect(listPath?.responses?.["400"]).toBeDefined();

    const facetsPath = doc.paths?.["/v1/issuance/tokens/facets"]?.get;
    expect(facetsPath).toBeDefined();
    expect(facetsPath?.operationId).toBe("listTokenFacets");
  });

  it("documents the transaction type filter", () => {
    const doc = createOpenApiDocument();

    const listPath = doc.paths?.["/v1/issuance/tokens/{tokenId}/transactions"]?.get;
    const queryParamNames = listPath?.parameters
      ?.filter((parameter) => "in" in parameter && parameter.in === "query")
      .map((parameter) => ("name" in parameter ? parameter.name : undefined));
    expect(queryParamNames).toEqual(expect.arrayContaining(["type", "status", "page", "pageSize"]));
  });

  it("documents the wallet metadata fast path and balance-on default", () => {
    const doc = createOpenApiDocument();
    const operation = doc.paths?.["/v1/wallets/{walletId}"]?.get;
    const includeBalance = operation?.parameters?.find(
      (parameter) => "name" in parameter && parameter.name === "includeBalance"
    );

    expect(includeBalance).toMatchObject({
      name: "includeBalance",
      in: "query",
      required: false,
      schema: { type: "string", enum: ["true", "false"] },
    });
    expect(JSON.stringify(includeBalance)).toContain("Defaults to true");
    expect(JSON.stringify(operation?.responses?.["200"])).toContain(
      "Omitted when includeBalance=false"
    );
  });

  it("documents wallet creation as exactly one owner: provider or connectionId", () => {
    const doc = createOpenApiDocument();
    const operation = doc.paths?.["/v1/wallets"]?.post;
    const requestSchema = getJsonSchema(operation?.requestBody);

    expect(
      requestSchema.anyOf?.map((variant) => ({ required: variant.required, not: variant.not }))
    ).toEqual([
      { required: ["provider"], not: { required: ["connectionId"] } },
      { required: ["connectionId"], not: { required: ["provider"] } },
    ]);
    expect(requestSchema.anyOf?.[1]?.properties?.connectionId).toMatchObject({
      type: "string",
      minLength: 1,
    });
    expect(requestSchema.properties).toBeUndefined();
    expect(requestSchema.example).toEqual({
      provider: "privy",
      label: "Treasury wallet",
      purpose: "transfer",
    });
  });

  it("documents no wallet provisioning on either API-key create route", () => {
    const doc = createOpenApiDocument();

    for (const path of ["/v1/api-keys", "/v1/projects/{projectId}/api-keys"]) {
      const operation = doc.paths?.[path]?.post;
      const requestSchema = getJsonSchema(operation?.requestBody);

      // Creating a key never creates a wallet (HOO-2099).
      for (const field of ["connectionId", "provisionWallet", "walletLabel", "walletPurpose"]) {
        expect(requestSchema.properties?.[field], `${path} ${field}`).toBeUndefined();
      }
      expect(requestSchema.example).toMatchObject({ walletIds: ["cwlt_0f2c8c1e"] });
      expect(operation?.responses?.["201"]).toBeDefined();
      expect(operation?.responses?.["400"]).toBeDefined();
    }
  });

  it("documents the 422 SIGNING_REJECTED response on sponsored submit operations", () => {
    const doc = createOpenApiDocument();
    // Earn's wallet submits are absent on purpose: no paymaster co-signs
    // them (the customer's wallet or the caller's own fee payer signs), so they
    // cannot answer SIGNING_REJECTED until SDP sponsors them (PRO-1744).
    const sponsored = [
      ["/v1/payments/transfers/execute", "post"],
      ["/v1/issuance/tokens/{tokenId}/mint/execute", "post"],
      ["/v1/dvp/trades/{tradeId}/settle", "post"],
    ] as const;
    for (const [path, method] of sponsored) {
      expect(doc.paths?.[path]?.[method]?.responses, path).toHaveProperty("422");
    }
    const codes = (doc.components?.schemas?.ApiErrorCode ?? doc.components?.schemas?.ErrorCode) as
      | { enum?: string[] }
      | undefined;
    if (codes?.enum) expect(codes.enum).toContain("SIGNING_REJECTED");
  });

  it("documents an optional owning Connection and request-time runtime admission", () => {
    const doc = createOpenApiDocument();
    const createWallet = getWalletResponseSchema(
      doc.paths?.["/v1/wallets"]?.post?.responses?.["201"]
    );
    const listWallet = getWalletListItemSchema(doc.paths?.["/v1/wallets"]?.get?.responses?.["200"]);
    const updateWallet = getWalletResponseSchema(
      doc.paths?.["/v1/wallets/{walletId}"]?.patch?.responses?.["200"]
    );
    const detailWallet = getWalletResponseSchema(
      doc.paths?.["/v1/wallets/{walletId}"]?.get?.responses?.["200"]
    );
    for (const walletSchema of [createWallet, listWallet, updateWallet, detailWallet]) {
      expect(walletSchema.properties).toHaveProperty("custodyConnectionId");
      expect(walletSchema.required).toContain("isRuntimeExecutionAllowed");
      expect(walletSchema.required).not.toContain("custodyConnectionId");
      expect(walletSchema.example).toMatchObject({
        isRuntimeExecutionAllowed: true,
        walletId: "privy_wallet_123",
      });
    }

    for (const walletSchema of [createWallet, listWallet, updateWallet]) {
      expect(walletSchema.required ?? []).not.toContain("provider");
    }
    expect(detailWallet.required).toContain("provider");
    expect(detailWallet.required ?? []).not.toContain("balance");
  });

  it("documents Connection-aware wallet resolution failures", () => {
    const doc = createOpenApiDocument();

    expect(doc.paths?.["/v1/wallets"]?.post?.responses).toHaveProperty("404");
    expect(doc.paths?.["/v1/wallets"]?.post?.responses).toHaveProperty("503");
    expect(doc.paths?.["/v1/wallets"]?.get?.responses).toHaveProperty("400");
    expect(doc.paths?.["/v1/wallets"]?.get?.responses).toHaveProperty("409");
    expect(doc.paths?.["/v1/wallets/balances/aggregate"]?.get?.responses).toHaveProperty("400");
    expect(doc.paths?.["/v1/wallets/balances/aggregate"]?.get?.responses).toHaveProperty("409");
    expect(doc.paths?.["/v1/wallets/{walletId}"]?.get?.responses).toHaveProperty("409");
    expect(doc.paths?.["/v1/wallets/{walletId}"]?.get?.responses).toHaveProperty("503");
    expect(doc.paths?.["/v1/wallets/{walletId}"]?.patch?.responses).toHaveProperty("409");
    expect(doc.paths?.["/v1/payments/wallets/{walletId}/balances"]?.get?.responses).toHaveProperty(
      "409"
    );
  });

  it("documents unavailable aggregates instead of partial wallet totals", () => {
    const operation = createOpenApiDocument().paths?.["/v1/wallets/balances/aggregate"]?.get;
    expect(operation?.responses).toHaveProperty("503");
    expect(operation?.description).toContain("rather than returning an incomplete total");
  });

  it("documents counterparty ramp requirements", () => {
    const doc = createOpenApiDocument();

    const paths = doc.paths;
    if (paths === undefined) {
      expect.fail("Expected OpenAPI paths");
    }
    const requirementsPathItem = paths["/v1/counterparties/{counterpartyId}/ramp-requirements"];
    if (requirementsPathItem === undefined) {
      expect.fail("Expected counterparty requirements path");
    }
    const requirementsPath = requirementsPathItem.get;
    if (requirementsPath === undefined) {
      expect.fail("Expected counterparty requirements GET operation");
    }
    expect(requirementsPath.operationId).toBe("getCounterpartyRequirements");
    const parameters = requirementsPath.parameters;
    if (parameters === undefined) {
      expect.fail("Expected counterparty requirements parameters");
    }
    expect(
      parameters
        .filter((parameter) => "in" in parameter && parameter.in === "query")
        .map((parameter) => ("name" in parameter ? parameter.name : undefined))
    ).toEqual(["provider", "direction", "assetRail", "fiatCurrency", "destinationCustodyWalletId"]);
    expect(requirementsPath.responses["200"]).toMatchSnapshot();
  });

  it("documents no wallet policy, approval or policy-profile endpoints (ADR 0006)", () => {
    for (const doc of [createOpenApiDocument(), createPublicOpenApiDocument(EXPERIMENTAL)]) {
      const paths = Object.keys(doc.paths ?? {});
      expect(paths.filter((path) => /polic|approval-requests/.test(path))).toEqual([]);
      expect(doc.tags?.map((tag) => tag.name)).not.toContain("Policies");
      expect(JSON.stringify(doc)).not.toContain("SIGNING_PENDING");
    }
  });

  it("limits the public document to supported public API families", () => {
    const doc = createPublicOpenApiDocument(EXPERIMENTAL);

    expect(doc.tags?.map((tag) => tag.name)).toEqual([
      "Health",
      "Wallets",
      "Integrations",
      "Issuance",
      "Payments",
      "Counterparties",
      "Asset Profiles",
      "Earn",
    ]);

    expect(doc.paths?.["/v1/organizations/{orgId}"]).toBeUndefined();
    expect(doc.paths?.["/v1/members"]).toBeUndefined();
    // Projects are a dashboard concept; an API key reads its integrations instead.
    expect(
      Object.keys(doc.paths ?? {}).filter((path) => /^\/v1\/projects(\/|$)/.test(path))
    ).toEqual([]);
    expect(doc.paths?.["/v1/integrations"]?.get).toBeDefined();
    expect(doc.paths?.["/admin/onboarding-allowlist"]).toBeUndefined();
    expect(doc.paths?.["/v1/onboarding/status"]).toBeUndefined();
    expect(doc.components?.securitySchemes?.adminKey).toBeUndefined();

    expect(doc.paths?.["/health"]?.get).toBeDefined();
    expect(doc.paths?.["/v1/wallets"]?.get).toBeDefined();
    expect(doc.paths?.["/v1/payments/transfers/execute"]?.post).toBeDefined();
  });

  // A deployment refuses every module outside its release channel with 403, so
  // the document it publishes must not list those routes.
  for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
    it(`${releaseChannel}: publishes no path whose module is outside the release channel`, () => {
      const modules: readonly string[] = SDP_RELEASE_CHANNELS[releaseChannel];
      const outside = Object.keys(createPublicOpenApiDocument({ releaseChannel }).paths ?? {})
        .map((path) => [path, routeOwnerOf(path)] as const)
        .filter(
          ([, owner]) => owner === undefined || (owner !== "core" && !modules.includes(owner))
        )
        .map(([path, owner]) => `${owner} ${path}`);
      expect(outside).toEqual([]);
    });
  }

  // Shared schemas name module values too (an API key's `earn:write` scope, a
  // `moonpay` transfer provider). No document may name a value its channel leaves out.
  for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
    it(`${releaseChannel}: names no enum value, example or default its release channel leaves out`, () => {
      const modules = publishedModules(releaseChannel);
      const leaked = new Set<string>();
      const visit = (node: unknown, inValues: boolean): void => {
        if (typeof node === "string") {
          if (inValues && !isValuePublished(node, modules, releaseChannel)) leaked.add(node);
          return;
        }
        if (Array.isArray(node)) {
          for (const entry of node) visit(entry, inValues);
          return;
        }
        if (node && typeof node === "object") {
          for (const [key, value] of Object.entries(node)) {
            visit(value, inValues || ["enum", "example", "examples", "default"].includes(key));
          }
        }
      };
      visit(createPublicOpenApiDocument({ releaseChannel }), false);
      expect([...leaked]).toEqual([]);
    });
  }

  // Common envelopes carry every AppError code; Earn's 501 narrows to NOT_IMPLEMENTED.
  it("lists every ErrorCode in common envelopes and NOT_IMPLEMENTED for Earn 501s", () => {
    const documents = [
      createOpenApiDocument(),
      ...SDP_RELEASE_CHANNEL_NAMES.map((releaseChannel) =>
        createPublicOpenApiDocument({ releaseChannel })
      ),
    ];
    for (const doc of documents) {
      const lists = errorEnvelopeCodes(doc);
      expect(lists.length).toBeGreaterThan(0);
      for (const { status, codes } of lists) {
        if (status === "501") expect(codes).toEqual(["NOT_IMPLEMENTED"]);
        else expect(codes).toEqual(ERROR_CODES);
      }
    }
  });

  it.each(["stable", "beta"] as const)(
    "%s hides ramp-only transfer fields and prose",
    (releaseChannel) => {
      const doc = createPublicOpenApiDocument({ releaseChannel });
      const request = getJsonSchema(
        doc.paths?.["/v1/payments/transfers/execute"]?.post?.requestBody
      );
      expect(request.properties).not.toHaveProperty("transferId");
      expect(request.properties).toHaveProperty("counterpartyAccountId");
      // All shared transfer responses, including batches, retry and recurring collect.
      const serializedPayments = JSON.stringify(
        Object.fromEntries(
          Object.entries(doc.paths).filter(([path]) => path.startsWith("/v1/payments/"))
        )
      );
      const serialized = JSON.stringify(doc);
      for (const field of [
        "deliveryMode",
        "fiatCurrency",
        "fiatAmount",
        "fiatPayout",
        "providerReference",
        "deliveryMismatch",
        "rampsMemo",
      ]) {
        expect(serializedPayments).not.toContain(`"${field}"`);
      }
      expect(serialized).not.toMatch(/\bramps?\b|onramp\.read|offramp\.read/i);
      const parameters = doc.paths?.["/v1/payments/transfers"]?.get?.parameters;
      expect(parameters).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "providerReference" })])
      );
      const transfer = getJsonSchema(
        doc.paths?.["/v1/payments/transfers/{transferId}"]?.get?.responses?.["200"]
      ).properties?.data?.properties?.transfer;
      expect(transfer).toBeDefined();
      for (const status of RAMP_ONLY_TRANSFER_STATUSES) {
        expect(JSON.stringify(transfer)).not.toContain(`"${status}"`);
      }
      // Payment requests own these statuses independently of Ramps.
      const paymentRequest = JSON.stringify(
        doc.paths?.["/v1/payments/requests/{paymentRequestId}/cancel"]
      );
      expect(paymentRequest).toContain("awaiting_payment");
      expect(serialized).not.toContain("x-sdp-module");
      expect(serialized).not.toContain("x-sdp-description-without-module");
    }
  );

  it("keeps the ramp transfer contract in experimental and internal documents", () => {
    for (const doc of [createPublicOpenApiDocument(EXPERIMENTAL), createOpenApiDocument()]) {
      expect(
        getJsonSchema(doc.paths?.["/v1/payments/transfers/execute"]?.post?.requestBody).properties
      ).toHaveProperty("transferId");
      expect(JSON.stringify(doc)).toContain('"deliveryMode"');
      expect(JSON.stringify(doc)).toContain('"settling"');
      expect(doc.paths?.["/v1/transactions"]?.get?.description).toContain(
        "`onramp.read` or `offramp.read` for a ramp transfer"
      );
    }
  });

  // A custody provider publishes where the channel offers it in either mode, and
  // local signing (local deployments only) never does. Pinned so a promotion is a visible change.
  it("names only Privy as a custody provider on stable, every one but local on experimental", () => {
    const stable = createPublicOpenApiDocument({ releaseChannel: "stable" });
    const serialized = JSON.stringify(stable);
    expect(CUSTODY_PROVIDERS.filter((provider) => serialized.includes(`"${provider}"`))).toEqual([
      "privy",
    ]);
    // Prose too: no description names a provider stable does not offer.
    const unpublishedLabels = CUSTODY_PROVIDERS.filter((provider) => provider !== "privy").map(
      (provider) => CUSTODY_PROVIDER_CATALOG_BY_ID[provider].label
    );
    expect(unpublishedLabels.filter((label) => serialized.includes(label))).toEqual([]);
    expect(serialized).not.toMatch(/fireblocks|coinbase/i);
    expect(createPublicSurfaceManifest("stable").custodyProviders).toEqual(["privy"]);

    const paths = stable.paths;
    expect(paths).toBeDefined();
    const createBody = getJsonSchema(paths?.["/v1/wallets"]?.post?.requestBody);
    const managedOwner = z
      .object({ properties: z.object({ provider: z.object({ enum: z.array(z.string()) }) }) })
      .parse(z.object({ anyOf: z.array(z.unknown()) }).parse(createBody).anyOf[0]);
    expect(managedOwner.properties.provider.enum).toEqual(["privy"]);
    expect(serialized).not.toContain("x-sdp-custody-mode");
    for (const path of [
      "/internal/dashboard/custody/setup",
      "/internal/dashboard/custody/fireblocks/proposals",
      "/internal/dashboard/custody/fireblocks/proposals/{kind}/{proposalId}/cancel",
    ]) {
      expect(paths?.[path]).toBeUndefined();
      expect(createOpenApiDocument().paths?.[path]).toBeDefined();
    }
    for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
      expect(JSON.stringify(createPublicOpenApiDocument({ releaseChannel }))).not.toContain(
        '"local"'
      );
    }
    expect(JSON.stringify(createOpenApiDocument())).toContain('"local"');

    const experimentalCreate = getJsonSchema(
      createPublicOpenApiDocument(EXPERIMENTAL).paths?.["/v1/wallets"]?.post?.requestBody
    );
    expect(JSON.stringify(experimentalCreate)).toContain(
      JSON.stringify(CUSTODY_PROVIDERS.filter((provider) => provider !== "local"))
    );
  });

  // GET /v1/integrations lists only the Earn shelf's providers, so no channel's
  // document names another Earn provider id.
  it("names only the Earn shelf's providers in every channel's document", () => {
    const offShelf = EARN_PROVIDERS.filter((provider) => !isEarnProviderOnShelf(provider));
    for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
      const serialized = JSON.stringify(createPublicOpenApiDocument({ releaseChannel }));
      expect(offShelf.filter((provider) => serialized.includes(`"${provider}"`))).toEqual([]);
    }

    const integrations = getJsonSchema(
      createPublicOpenApiDocument(EXPERIMENTAL).paths?.["/v1/integrations"]?.get?.responses?.["200"]
    );
    const earnEntries = (
      integrations.properties?.data?.properties?.providers?.items?.oneOf ?? []
    ).flatMap((family) =>
      (family.oneOf ?? [family]).filter((entry) => entry.properties?.family?.enum?.[0] === "earn")
    );
    expect(earnEntries.map((entry) => entry.properties?.provider?.enum)).toEqual([
      EARN_SHELF_PROVIDERS,
      EARN_SHELF_PROVIDERS,
    ]);
  });

  it("drops a custody provider's own transfer fields where the channel does not publish it", () => {
    const transfer = (releaseChannel: "stable" | "experimental") =>
      JSON.stringify(
        getJsonSchema(
          createPublicOpenApiDocument({ releaseChannel }).paths?.[
            "/v1/payments/transfers/{transferId}"
          ]?.get?.responses?.["200"]
        )
      );
    expect(transfer("stable")).not.toMatch(/fireblocks/i);
    expect(transfer("experimental")).toContain('"fireblocks"');
    expect(transfer("experimental")).not.toContain("x-sdp-custody-provider");
  });

  // A deployment stores values a narrower channel no longer documents (a key
  // saved with `tokens:read` before a downgrade, or created on another
  // channel's dashboard). Response enums therefore open up rather than narrow,
  // so stored records still validate, while request enums list what it accepts.
  it("narrows request enums and opens response enums that lose values", () => {
    const doc = createPublicOpenApiDocument({ releaseChannel: "stable" });
    const create = JSON.stringify(getJsonSchema(doc.paths?.["/v1/wallets"]?.post?.requestBody));
    expect(create).toContain('"fee_payer"');
    expect(create).not.toContain('"mint_authority"');

    const read = JSON.stringify(
      getJsonSchema(doc.paths?.["/v1/wallets/{walletId}"]?.get?.responses?.["200"])
    );
    expect(read).toContain('"purpose"');
    expect(read).not.toContain('"mint_authority"');
    expect(read).not.toContain('"fee_payer"');
  });

  it("names the hidden families' actions in no channel's document or surface manifest", () => {
    expect([...hiddenValues()].sort()).toEqual([
      "feedback.execute",
      "organizations.manage",
      "organizations.read",
    ]);
    for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
      const published = JSON.stringify(createPublicOpenApiDocument({ releaseChannel }));
      const manifest = createPublicSurfaceManifest(releaseChannel);
      for (const value of hiddenValues()) {
        expect(published).not.toContain(`"${value}"`);
      }
      expect(manifest.grantableActions.map(({ module }) => module)).not.toContain("organizations");
    }
  });

  it("publishes general limits everywhere and Earn budgets only on Earn channels", () => {
    for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
      const { modules, rateLimits } = createPublicSurfaceManifest(releaseChannel);
      expect(rateLimits).toEqual({
        windowSeconds: RATE_LIMIT_WINDOW_MS / 1000,
        perApiKey: API_KEY_MAX_REQUESTS,
        unauthenticatedPerIp: ANONYMOUS_MAX_REQUESTS,
        metered: modules.includes("earn")
          ? [
              { operation: expect.stringMatching(/position reads/), actorMax: 120, orgMax: 600 },
              { operation: expect.stringMatching(/eligibility/), actorMax: 30, orgMax: 120 },
              {
                operation: expect.stringMatching(/deposit preparation and deposit refresh/),
                actorMax: 60,
                orgMax: 240,
              },
            ]
          : [],
      });
    }
  });

  it("keeps the values of modules a channel runs", () => {
    const stable = JSON.stringify(createPublicOpenApiDocument({ releaseChannel: "stable" }));
    expect(stable).toContain('"fee_payer"');
    const experimental = JSON.stringify(createPublicOpenApiDocument(EXPERIMENTAL));
    for (const value of ["mint_authority", "moonpay"]) {
      expect(experimental).toContain(`"${value}"`);
    }
    expect(classifiedValues()).toContain("earn.execute");
  });

  it("documents only the stable modules for production", () => {
    const stable = createPublicOpenApiDocument({ releaseChannel: "stable" });
    expect(stable.tags?.map((tag) => tag.name)).toEqual([
      "Health",
      "Wallets",
      "Integrations",
      "Payments",
      "Counterparties",
    ]);
    expect(stable.paths?.["/v1/payments/recurring-payments"]?.post).toBeDefined();
    expect(stable.paths?.["/v1/payments/ramps/onramp/start"]).toBeUndefined();
    expect(stable.paths?.["/v1/counterparties/{counterpartyId}/ramp-requirements"]).toBeUndefined();
    expect(stable.paths?.["/v1/issuance/tokens"]).toBeUndefined();
  });

  it("documents the DvP trade routes on the internal document only", () => {
    const internal = createOpenApiDocument();
    const publicDocument = createPublicOpenApiDocument(EXPERIMENTAL);

    expect(internal.paths?.["/v1/dvp/trades"]?.post).toBeDefined();
    expect(internal.paths?.["/v1/dvp/trades"]?.get).toBeDefined();
    expect(internal.paths?.["/v1/dvp/trades/{tradeId}"]?.get).toBeDefined();
    expect(internal.components?.schemas?.DvpTrade).toBeDefined();

    expect(Object.keys(publicDocument.paths ?? {}).filter((p) => p.includes("/dvp"))).toEqual([]);
    expect((publicDocument.tags ?? []).map((tag) => tag.name)).not.toContain("DvP");
  });

  // Every 64-bit value on this surface is a string. A JSON number rounds above
  // 2^53, and the nonce is a PDA seed, so a rounded value names an escrow
  // address that does not exist. Documenting one as a number would hand a
  // generated client the bug.
  it("documents DvP u64 fields as strings, never numbers", () => {
    const doc = createOpenApiDocument();
    const trade = doc.components?.schemas?.DvpTrade as {
      properties: Record<string, { type?: string }>;
    };

    for (const field of ["nonce", "expiryTimestamp"]) {
      expect(trade.properties[field]?.type).toBe("string");
    }

    const createBody = JSON.stringify(doc.paths?.["/v1/dvp/trades"]?.post?.requestBody);
    expect(createBody).not.toContain('"type":"number"');
    expect(createBody).not.toContain('"type":"integer"');
  });
});

/**
 * The documented `Idempotency-Key` header follows each route's declared
 * `idempotent()` mode (ADR 0009), so the reference cannot drift from the code:
 * required where the chain requires it, optional where it accepts it, and
 * absent on every other mutating route of a `stable` module.
 */
const MUTATING_OPERATION_KEYS = {
  DELETE: "delete",
  PATCH: "patch",
  POST: "post",
  PUT: "put",
} as const satisfies Record<string, string>;

/** A `"METHOD /path"` route key, split into its method and path. */
const mutatingRouteSchema = z.tuple([
  z.enum(["DELETE", "PATCH", "POST", "PUT"]),
  z.string().startsWith("/"),
]);

/** The OpenAPI operation a `"METHOD /path"` route key names, if the document has one. */
function operationFor(document: ReturnType<typeof createOpenApiDocument>, route: string) {
  const [method, path] = mutatingRouteSchema.parse(route.split(" "));
  return document.paths?.[path]?.[MUTATING_OPERATION_KEYS[method]];
}

describe("OpenAPI Idempotency-Key headers", () => {
  // Declared routes with no public operation yet; adding one is deliberate.
  const UNDOCUMENTED: readonly string[] = [
    // Dashboard-only CSR registration must not be promoted to a public API.
    ...INTERNAL_IDEMPOTENCY_REQUIRED_ROUTES,
  ];

  function declaredModes() {
    const modes = new Map<string, ReturnType<typeof declaredIdempotency>>();
    for (const step of stableMutatingRouteSteps()) {
      const key = step.route.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
      const mode = declaredIdempotency(step.handler);
      if (mode !== undefined || !modes.has(key)) modes.set(key, mode ?? modes.get(key));
    }
    return modes;
  }

  const doc = createOpenApiDocument();

  function idempotencyHeaderOf(route: string) {
    return (operationFor(doc, route)?.parameters ?? []).find(
      (parameter) =>
        "in" in parameter && parameter.in === "header" && parameter.name === "Idempotency-Key"
    );
  }

  function documentedHeader(route: string) {
    if (operationFor(doc, route) === undefined) return undefined;
    const header = idempotencyHeaderOf(route);
    if (header === undefined) return "absent";
    return "required" in header && header.required ? "required" : "accepted";
  }

  const modes = declaredModes();
  const canTakeOverLapsed = new Set(
    stableMutatingRouteSteps()
      .filter(
        (step) =>
          declaresIdempotencyRerun(step.handler) ||
          declaredIdempotencyRecovery(step.handler) === "record"
      )
      .map((step) => step.route.replace(/:([A-Za-z0-9_]+)/g, "{$1}"))
  );

  it("documents the header as each route's chain declares it", () => {
    const documented = [...modes].map(
      ([route, mode]) =>
        [route, documentedHeader(route) ?? "undocumented", mode ?? "absent"] as const
    );
    const drift = documented.filter(([route, header, mode]) =>
      header === "undocumented"
        ? mode !== "absent" && !UNDOCUMENTED.includes(route)
        : header !== mode
    );
    expect(drift).toEqual([]);
    expect(documented.filter(([, header]) => header === "required").length).toBeGreaterThan(0);
    expect(documented.filter(([, header]) => header === "accepted").length).toBeGreaterThan(0);
  });

  it("documents the idempotency error codes on every route that takes a key", () => {
    const missing = [...modes]
      .filter(([route, mode]) => mode !== undefined && !UNDOCUMENTED.includes(route))
      .flatMap(([route]) => {
        const responses = operationFor(doc, route)?.responses ?? {};
        return ["400", "409", "422"]
          .filter((status) => !(status in responses))
          .map((status) => `${route} ${status}`);
      });
    expect(missing).toEqual([]);
  });

  it("documents IDEMPOTENCY_KEY_OUTCOME_UNKNOWN only where the chain blocks a lapsed key", () => {
    const drift = [...modes]
      .filter(([route, mode]) => mode !== undefined && !UNDOCUMENTED.includes(route))
      .filter(([route]) => {
        const header = idempotencyHeaderOf(route);
        const description =
          header !== undefined && "description" in header ? header.description : "";
        return (
          description?.includes("IDEMPOTENCY_KEY_OUTCOME_UNKNOWN") === canTakeOverLapsed.has(route)
        );
      })
      .map(([route]) => route);
    expect(drift).toEqual([]);
    expect(canTakeOverLapsed.has("POST /v1/payments/requests/{paymentRequestId}/cancel")).toBe(
      true
    );
  });
});

/**
 * Every route in the shared `IDEMPOTENCY_REQUIRED_ROUTES` (the list the route
 * inventory asserts against the chains) is documented as requiring the key on
 * every public surface a caller copies from: the public OpenAPI document, the
 * Postman collection, the idempotency guide and llms-full.txt. Adding a route
 * to the list fails here until each surface says so.
 */
describe("Idempotency-Key required routes on public surfaces", () => {
  it("keeps internal key-generation routes out of public API surfaces", () => {
    const publicDocument = createPublicOpenApiDocument(EXPERIMENTAL);
    for (const route of INTERNAL_IDEMPOTENCY_REQUIRED_ROUTES) {
      expect(operationFor(publicDocument, route)).toBeUndefined();
    }
  });

  const postmanItemSchema = z.object({
    get item() {
      return z.array(postmanItemSchema).optional();
    },
    request: z
      .object({
        method: z.string(),
        url: z.union([z.string(), z.object({ raw: z.string().optional() })]),
        header: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
      })
      .optional(),
  });
  type PostmanItem = z.infer<typeof postmanItemSchema>;

  const toOpenApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
  const required = IDEMPOTENCY_REQUIRED_ROUTES.map((route) => {
    const [method, path] = mutatingRouteSchema.parse(route.split(" "));
    return { route, method, path: toOpenApiPath(path) };
  });
  const readDocsFile = (relative: string) =>
    readFileSync(new URL(`../../../sdp-docs/${relative}`, import.meta.url), "utf8");

  it("marks the header required in the public OpenAPI document", () => {
    const publicDocument = createPublicOpenApiDocument(EXPERIMENTAL);
    const notRequired = required
      .filter(({ method, path }) => {
        const operation = operationFor(publicDocument, `${method} ${path}`);
        const header = (operation?.parameters ?? []).find(
          (parameter) =>
            "in" in parameter && parameter.in === "header" && parameter.name === "Idempotency-Key"
        );
        return !(header !== undefined && "required" in header && header.required === true);
      })
      .map(({ route }) => route);
    expect(notRequired).toEqual([]);
  });

  it("sends a saved per-operation key from the Postman collection", () => {
    const collection = postmanItemSchema.parse(
      JSON.parse(
        readDocsFile("public/postman/solana-developer-platform-public.postman_collection.json")
      )
    );
    const keyed = new Set<string>();
    const walk = (items: PostmanItem[]) => {
      for (const item of items) {
        if (item.item) walk(item.item);
        const request = item.request;
        if (!request) continue;
        const raw = typeof request.url === "string" ? request.url : (request.url.raw ?? "");
        const header = request.header?.find((h) => h.key === "Idempotency-Key");
        if (header && /^\{\{idempotencyKey\.[^}]+\}\}$/.test(header.value)) {
          const path = raw.replace("{{baseUrl}}", "").replace(/\{\{([A-Za-z0-9_]+)\}\}/g, "{$1}");
          keyed.add(`${request.method} ${path}`);
        }
      }
    };
    walk(collection.item ?? []);
    const missing = required
      .filter(({ method, path }) => !keyed.has(`${method} ${path}`))
      .map(({ route }) => route);
    expect(missing).toEqual([]);
  });

  it("lists every required route in the idempotency guide and llms-full.txt", () => {
    const guide = readDocsFile("content/docs/developing-with-sdp/idempotency.mdx");
    const llms = readDocsFile("public/llms-full.txt");
    const missing = required.flatMap(({ route, method, path }) => {
      const line = `- \`${method} ${path}\``;
      return [
        ...(guide.includes(line) ? [] : [`guide: ${route}`]),
        ...(llms.includes(line) ? [] : [`llms-full.txt: ${route}`]),
      ];
    });
    expect(missing).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { earnRoutes } from "@/routes/earn";
import { operations } from "@/routes/operations";
import { EARN_GROUPS } from "./paths/earn-groups";
import { DOCS_GROUP } from "./paths/helpers";
import { createOpenApiDocument, createPublicOpenApiDocument } from "./spec";

describe("Earn API contract coverage", () => {
  it("documents every mounted Earn operation internally, with an operation id and response", () => {
    const document = createOpenApiDocument();
    const runtime = new Set(
      earnRoutes.routes
        .filter((route) => ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.method))
        .map(
          (route) => `${route.method} /v1/earn${route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`
        )
    );
    const documented = new Set(
      Object.entries(document.paths)
        .filter(([path]) => path.startsWith("/v1/earn/"))
        .flatMap(([path, item]) =>
          Object.entries(item)
            .filter(([method]) => ["get", "post", "put", "patch", "delete"].includes(method))
            .map(([method, operation]) => {
              expect(operation).toHaveProperty("operationId");
              if (path.endsWith("/documents")) {
                expect(operation).toHaveProperty("responses.201");
                expect(operation).not.toHaveProperty("responses.200");
              } else {
                expect(operation).toHaveProperty("responses.200");
              }
              expect(operation).not.toHaveProperty("responses.410");
              return `${method.toUpperCase()} ${path}`;
            })
        )
    );
    expect([...documented].sort()).toEqual([...runtime].sort());
  });

  it("documents missing wallets and out-of-scope movements on both position reads", () => {
    const { paths } = createPublicOpenApiDocument({ releaseChannel: "beta" });
    for (const path of ["/v1/earn/positions", "/v1/earn/positions/{positionId}"]) {
      expect(paths[path].get?.responses, path).toHaveProperty("404");
    }
  });

  it("documents customer identity and legacy rows only on dashboard reads", () => {
    const internal = createOpenApiDocument();
    const published = createPublicOpenApiDocument({ releaseChannel: "experimental" });
    for (const field of ["activityWallet", "ownerWallets", "legacyMovements"]) {
      expect(JSON.stringify(internal)).toContain(`"${field}"`);
      expect(JSON.stringify(published)).not.toContain(`"${field}"`);
    }
    expect(published.paths["/v1/earn/customer-reference"]).toBeUndefined();
    expect(published.paths["/v1/earn/customer-totals"]).toBeUndefined();
  });

  it("authenticates every Earn operation and publishes only the core group", () => {
    const internal = createOpenApiDocument();
    const published = createPublicOpenApiDocument({ releaseChannel: "experimental" });
    for (const [path, item] of Object.entries(internal.paths)) {
      if (!path.startsWith("/v1/earn/")) continue;
      for (const method of ["get", "post", "put", "patch", "delete"] as const) {
        const operation = item[method];
        if (!operation) continue;
        expect(operation.security).toBeDefined();
        expect(operation.security).not.toContainEqual({});
        const publicOperation = published.paths[path]?.[method];
        if (operation[DOCS_GROUP] === EARN_GROUPS.core) {
          expect(publicOperation).toBeDefined();
          expect(publicOperation?.security).toEqual([{ apiKeyAuth: [] }]);
        } else {
          expect(publicOperation).toBeUndefined();
        }
      }
    }
  });

  it("documents a generic deposit conflict and keeps the freeze restriction internal", () => {
    const internal = createOpenApiDocument();
    const published = createPublicOpenApiDocument({ releaseChannel: "experimental" });
    expect(internal.paths["/v1/earn/deposit-eligibility"]?.get?.responses[200]).toHaveProperty(
      "content.application/json.schema.properties.data.properties.restriction.enum",
      ["fund_frozen"]
    );
    expect(JSON.stringify(published)).not.toContain("fund_frozen");
    for (const path of ["/v1/earn/deposit", "/v1/operations/{operationId}/refresh"]) {
      const responses = published.paths[path]?.post?.responses;
      expect(responses?.[409]).toHaveProperty(
        "description",
        expect.stringContaining("deposit_ineligible")
      );
      expect(JSON.stringify(responses?.[400])).not.toContain("deposit_ineligible");
    }
  });

  it("documents an unsupported provider on refresh and cancel, never on submit", () => {
    const { paths } = createPublicOpenApiDocument({ releaseChannel: "beta" });
    const responses = (action: "submit" | "refresh" | "cancel") =>
      paths[`/v1/operations/{operationId}/${action}`].post?.responses;
    expect(responses("submit")).toHaveProperty("202");
    expect(responses("submit")).not.toHaveProperty("501");
    for (const action of ["refresh", "cancel"] as const) {
      expect(responses(action), action).toHaveProperty("501");
    }
  });

  it("names the cause of a missing wallet and an unconfirmed movement on list reads", () => {
    const { paths } = createPublicOpenApiDocument({ releaseChannel: "beta" });
    for (const [path, status] of [
      ["/v1/operations", 404],
      ["/v1/earn/positions", 404],
      ["/v1/earn/positions", 503],
    ] as const) {
      expect(paths[path].get?.responses[status], `${status} ${path}`).toHaveProperty(
        "description",
        expect.not.stringMatching(/^Error$/)
      );
    }
  });

  it("groups every Earn operation and follows the module release channel", () => {
    const groups = new Set<string>();
    let operationCount = 0;
    const internal = createOpenApiDocument();
    for (const [path, item] of Object.entries(internal.paths)) {
      // Operations track Earn's actions and sit in Earn's reference as their own group.
      if (!path.startsWith("/v1/earn/") && !path.startsWith("/v1/operations")) continue;
      for (const method of ["get", "post", "put"] as const) {
        const operation = item[method];
        if (!operation) continue;
        if (method !== "get") {
          for (const status of [400, 409, 413, 422]) {
            expect(operation.responses, `${method} ${path}`).toHaveProperty(String(status));
          }
        }
        operationCount += 1;
        const group = operation[DOCS_GROUP];
        expect(Object.values(EARN_GROUPS)).toContain(group);
        if (typeof group === "string") groups.add(group);
      }
    }
    expect([...groups].sort()).toEqual(Object.values(EARN_GROUPS).sort());
    expect(operationCount).toBe(19);

    const corePaths = Object.entries(internal.paths)
      .filter(
        ([path, item]) =>
          path.startsWith("/v1/earn/") &&
          [item.get, item.post].some((operation) => operation?.[DOCS_GROUP] === EARN_GROUPS.core)
      )
      .map(([path]) => path)
      .sort();
    expect(corePaths).toHaveLength(5);
    for (const releaseChannel of ["stable", "beta", "experimental"] as const) {
      const published = createPublicOpenApiDocument({ releaseChannel });
      expect(
        Object.keys(published.paths)
          .filter((path) => path.startsWith("/v1/earn/"))
          .sort()
      ).toEqual(releaseChannel === "stable" ? [] : corePaths);
    }
  });

  it("documents the mounted lifecycle and publishes it with Earn", () => {
    const internal = createOpenApiDocument();
    const mounted = [
      ...new Set(
        operations.routes
          .filter((route) => ["GET", "POST"].includes(route.method))
          .map(
            (route) =>
              `${route.method} /v1/operations${route.path === "/" ? "" : route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`
          )
      ),
    ].sort();
    const documented = Object.entries(internal.paths)
      .filter(([path]) => path.startsWith("/v1/operations"))
      .flatMap(([path, item]) =>
        Object.entries(item)
          .filter(([method]) => ["get", "post"].includes(method))
          .map(([method]) => `${method.toUpperCase()} ${path}`)
      )
      .sort();
    expect(documented).toEqual(mounted);
    expect(documented).toHaveLength(5);
    for (const releaseChannel of ["stable", "beta", "experimental"] as const) {
      const published = createPublicOpenApiDocument({ releaseChannel });
      for (const path of [
        "/v1/earn/discovery",
        "/v1/earn/positions",
        "/v1/earn/positions/{positionId}",
        "/v1/earn/deposit",
        "/v1/earn/withdraw",
        ...Object.keys(internal.paths).filter((path) => path.startsWith("/v1/operations")),
      ]) {
        if (releaseChannel === "stable") expect(published.paths[path]).toBeUndefined();
        else expect(published.paths[path]).toBeDefined();
      }
    }
  });
});

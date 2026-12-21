import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { discoveryRule } from "./docs-discovery-firewall.mjs";
import { deployments, docsOrigin } from "./lib/docs-deployments.mjs";
import { checkResource, probes } from "./smoke-docs-discovery.mjs";

// Evaluate the emitted Vercel condition groups (OR of ANDs), so a missing host
// or method constraint in any one group fails the negative cases below.
function matches(rule, request) {
  return rule.conditionGroup.some(({ conditions }) =>
    conditions.every(({ type, key, op, value, neg }) => {
      const actual = type === "header" ? request.headers[key] : request[type];
      const match = {
        eq: () => actual === value,
        inc: () => value.includes(actual),
        re: () => new RegExp(value, "i").test(actual),
        ex: () => actual !== undefined,
      }[op]();
      return neg ? !match : match;
    })
  );
}

const accept = { accept: "text/markdown" };
const corpus = readFileSync(
  new URL("../apps/sdp-docs/public/llms-full.txt", import.meta.url),
  "utf8"
);
const pages = Array.from(
  corpus.matchAll(/^Source: (https:\/\/\S+)$/gm),
  ([, url]) => new URL(url).pathname
);

test("discovery requires an explicit supported deployment", () => {
  for (const resolve of [docsOrigin, discoveryRule]) {
    assert.throws(() => resolve(), /Expected one of/);
    assert.throws(() => resolve("preview"), /Expected one of/);
    assert.throws(() => resolve("constructor"), /Expected one of/);
  }
});

for (const [deployment, origin] of Object.entries(deployments)) {
  test(`${deployment} only exempts public discovery reads on its own host`, () => {
    const rule = discoveryRule(deployment);
    const host = new URL(origin).hostname;
    assert.deepEqual(rule.action.mitigate, { action: "bypass", bypassSystem: false });
    for (const probe of probes) {
      const headers = probe.accept ? { accept: probe.accept } : {};
      const request = { path: probe.path, headers, host, method: "GET" };
      assert.ok(matches(rule, request), probe.path);
      assert.ok(matches(rule, { ...request, method: "HEAD" }));
      assert.ok(!matches(rule, { ...request, host: "preview.vercel.app" }));
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        assert.ok(!matches(rule, { ...request, method }), `${method} ${probe.path}`);
      }
    }

    const allowed = (path, headers) => matches(rule, { path, headers, host, method: "GET" });
    assert.ok(pages.includes("/docs/earn/balances"));
    for (const path of pages) {
      assert.ok(allowed(`${path}.md`, {}), path);
      assert.ok(allowed(path, accept), path);
      assert.ok(!allowed(path, {}), path);
    }
    for (const path of [
      "/",
      "/sign-in",
      "/dashboard",
      "/dashboard/docs.md",
      "/api/dashboard",
      "/api/docs-md",
      "/provider-onboarding",
      "/docs/api/search",
      "/docs/api/skill",
      "/docs/api/test.md",
      "/docs/ai/other.md",
      "/docs/images/logo.md",
      "/docs/_next/static",
      "/docs/postman/collection.json",
      "/docs/../dashboard.md",
      "/docs/%2e%2e/dashboard.md",
      "/docs//page.md",
      "/docs/page.mdx",
      "/other.md",
      "/llms.txt.bak",
      "/SKILL.md/extra",
    ]) {
      assert.ok(!allowed(path, accept), path);
    }
    for (const header of [
      "text/markdown;q=1",
      "text/markdown, text/html;q=0.9",
      "text/markdown, text/html, */*",
      "text/markdown; q=1.000, */*",
    ]) {
      assert.ok(allowed("/docs/reference/docs-for-ai", { accept: header }), header);
    }
    for (const header of [
      "text/html",
      "*/*",
      "text/markdown-extra",
      "text/html, text/markdown;q=0.5",
      "text/markdown;q=0",
      "text/markdown;q=0.0, text/html",
      "text/markdown;q=0.8, text/html;q=0.9",
      "text/markdown;q=0.8, */*",
    ]) {
      assert.ok(!allowed("/docs", { accept: header }), header);
    }
    assert.ok(!allowed("/docs", { ...accept, rsc: "1" }));
    assert.ok(!allowed("/docs", { ...accept, "next-router-prefetch": "1" }));
  });
}

test("smoke probes use only plain GET or Markdown negotiation and check real discovery files", async (t) => {
  assert.ok(
    probes.some(
      ({ path, accept }) => !path.endsWith(".md") && accept === "text/markdown, text/html, */*"
    )
  );
  for (const probe of probes) {
    const body =
      probe.path.startsWith("/docs") && probe.type === "text/markdown"
        ? "> Solana Developer Platform docs, served as Markdown.\n\n# AI resources\n\n- [AI resources](/docs/reference/docs-for-ai)"
        : readFileSync(
            new URL(`../apps/sdp-docs/public/${probe.path.split("/").at(-1)}`, import.meta.url),
            "utf8"
          );
    const mock = t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url.pathname, probe.path);
      assert.equal(options.redirect, "manual");
      assert.deepEqual(options.headers, probe.accept ? { accept: probe.accept } : {});
      return new Response(body, { headers: { "content-type": `${probe.type}; charset=utf-8` } });
    });
    assert.equal(await checkResource(deployments.production, probe), body);
    mock.mock.restore();
  }
});

test("smoke rejects challenges, redirects, wrong MIME and mislabeled content", async (t) => {
  const probe = probes.find(({ path }) => path === "/llms.txt");
  const challenge = "<html>Vercel Security Checkpoint</html>";
  const valid = probe.markers.join("\n");
  for (const [status, type, body, headers] of [
    [429, "text/html", challenge],
    [302, "text/plain", valid],
    [200, "text/html", valid],
    [200, "text/plain", valid, { "x-vercel-mitigated": "challenge" }],
    [200, "text/plain", challenge],
    [200, "text/plain", corpus],
  ]) {
    const mock = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(body, { status, headers: { "content-type": type, ...headers } })
    );
    await assert.rejects(checkResource(deployments.devnet, probe), /expected/);
    mock.mock.restore();
  }
});

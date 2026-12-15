import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { NextConfig } from "next";

type Rewrite = { source: string; destination: string };

async function rewritesOf(config: NextConfig): Promise<Rewrite[]> {
  const result = await config.rewrites?.();
  if (result === undefined) {
    return [];
  }
  if (Array.isArray(result)) {
    return result;
  }
  return [...(result.beforeFiles ?? []), ...(result.afterFiles ?? []), ...(result.fallback ?? [])];
}

describe("next.config rewrites", () => {
  // Next forwards every request header with a rewrite to another origin, the
  // visitor's cookies included, so this app only rewrites onto its own paths.
  it("stay on this app's own origin", async () => {
    const configUrl = pathToFileURL(path.resolve(import.meta.dirname, "..", "next.config.mjs"));
    const config: { default: NextConfig } = await import(configUrl.href);
    const offOrigin = (await rewritesOf(config.default)).filter(
      ({ destination }) => !destination.startsWith("/") || destination.startsWith("//")
    );
    assert.deepEqual(offOrigin, []);
  });
});

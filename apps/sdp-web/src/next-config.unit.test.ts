import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";

describe("Docs proxy rewrites", () => {
  it.each([
    ["/llms.txt", "/docs/ai/llms.txt"],
    ["/llms-full.txt", "/docs/ai/llms-full.txt"],
    ["/SKILL.md", "/SKILL.md"],
    ["/docs.md", "/docs.md"],
  ])("serves %s from the docs app's %s", async (source, docsPath) => {
    const rewrites = await nextConfig.rewrites?.();

    expect(rewrites).toContainEqual({
      source,
      destination: expect.stringMatching(new RegExp(`^https?://[^/]+${docsPath}$`)),
    });
  });
});

describe("Response headers", () => {
  it("refuses framing on every route", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const everyRoute = rules.find((rule) => rule.source === "/:path*");

    expect(everyRoute?.headers).toEqual(
      expect.arrayContaining([
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
      ])
    );
  });

  it("sets no other framing policy that could conflict", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const framing = rules.flatMap((rule) =>
      rule.headers
        .filter((header) =>
          ["x-frame-options", "content-security-policy"].includes(header.key.toLowerCase())
        )
        .map((header) => ({ source: rule.source, ...header }))
    );

    expect(framing.every((header) => header.source === "/:path*")).toBe(true);
  });
});

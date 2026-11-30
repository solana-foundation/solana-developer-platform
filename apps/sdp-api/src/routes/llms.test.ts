import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { app } from "@/index";
import { createPublicOpenApiDocument } from "@/openapi/spec";
import { env } from "@/test/helpers/env";

async function llmsBody(
  releaseChannel: string,
  deployment: { PUBLIC_API_ORIGIN?: string; FRONTEND_URL?: string } = {}
): Promise<string> {
  const res = await app.request(
    "/llms.txt",
    {},
    { ...env, ...deployment, SDP_RELEASE_CHANNEL: releaseChannel }
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/plain");
  return res.text();
}

function familySection(body: string): string {
  const sections = body.split("## Public endpoint families\n");
  expect(sections).toHaveLength(2);
  const section = sections[1];
  if (section === undefined) throw new Error("Missing public endpoint families section");
  return section.split("\n\n")[0];
}

describe("GET /llms.txt", () => {
  it("returns the public API discovery document", async () => {
    const body = await llmsBody("experimental");

    expect(body).toContain("/openapi.json");
    expect(body).toContain("https://platform.solana.com/docs/reference/api");
    // Keys are managed in the dashboard by a signed-in person (HOO-2099).
    expect(body).not.toContain("/v1/api-keys");
    expect(body).toContain("/v1/wallets");
    expect(body).toContain("/v1/issuance");
    expect(body).toContain("/v1/compliance");
    expect(body).toContain("/v1/earn");
    expect(body).not.toContain("/admin/onboarding-allowlist");
    expect(body).not.toContain("/v1/onboarding");
    expect(body).not.toContain("/v1/organizations");
  });

  it.each(["beta", "stable"])("lists only the families %s publishes", async (channel) => {
    const body = await llmsBody(channel);

    expect(body).toContain("/v1/payments");
    expect(body).not.toContain("/v1/compliance");
    expect(body).not.toContain("/v1/issuance");
  });

  it.each(["experimental", "beta", "stable"] as const)(
    "%s groups the published operation lifecycle under Earn",
    async (releaseChannel) => {
      const body = await llmsBody(releaseChannel);
      const published = releaseChannel !== "stable";
      expect(body.includes("/v1/earn")).toBe(published);
      expect(familySection(body)).not.toMatch(/^- Operations:/m);
      const document = createPublicOpenApiDocument({ releaseChannel });
      expect(document.paths?.["/v1/operations"]?.get?.tags).toEqual(
        published ? ["Earn"] : undefined
      );
    }
  );

  it("matches the committed docs family list on experimental", async () => {
    const docs = await readFile(
      new URL("../../../sdp-docs/public/llms.txt", import.meta.url),
      "utf8"
    );
    const production = { PUBLIC_API_ORIGIN: "https://sdp-api.solana.com" };
    expect(familySection(docs)).toBe(familySection(await llmsBody("experimental", production)));
  });

  it("points a devnet reader at devnet's API and docs, never production's", async () => {
    const body = await llmsBody("beta", {
      PUBLIC_API_ORIGIN: "https://sdp-api-devnet.solana.com",
      FRONTEND_URL: "https://platform-devnet.solana.com",
    });

    expect(body).toContain("https://sdp-api-devnet.solana.com/openapi.json");
    expect(body).toContain("https://platform-devnet.solana.com/docs/reference/api");
    expect(body).not.toContain("https://sdp-api.solana.com");
    expect(body).not.toContain("https://platform.solana.com");
  });
});

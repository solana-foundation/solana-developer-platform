import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SDP_API_URL, DEFAULT_SDP_DOCS_URL, toDeploymentUrls } from "@sdp/types/site";

const devnet = {
  docsUrl: "https://platform-devnet.solana.com/docs",
  apiUrl: "https://sdp-api-devnet.solana.com",
};

describe("toDeploymentUrls", () => {
  it("leaves production's text as it is", () => {
    const text = `[OpenAPI](${DEFAULT_SDP_API_URL}/openapi.json) [Docs](${DEFAULT_SDP_DOCS_URL}/earn.md)`;
    assert.equal(
      toDeploymentUrls(text, { docsUrl: DEFAULT_SDP_DOCS_URL, apiUrl: DEFAULT_SDP_API_URL }),
      text
    );
  });

  it("points docs, discovery files and the API at the deployment", () => {
    const text = [
      "https://platform.solana.com/docs.md",
      "https://platform.solana.com/docs/earn.md",
      "https://platform.solana.com/docs/ai/llms.txt",
      "https://platform.solana.com/llms.txt",
      "https://platform.solana.com/SKILL.md",
      "Base URL: https://sdp-api.solana.com.",
      "https://sdp-api.solana.com/openapi.json",
    ].join("\n");
    assert.equal(
      toDeploymentUrls(text, devnet),
      [
        "https://platform-devnet.solana.com/docs.md",
        "https://platform-devnet.solana.com/docs/earn.md",
        "https://platform-devnet.solana.com/docs/ai/llms.txt",
        "https://platform-devnet.solana.com/docs/ai/llms.txt",
        "https://platform-devnet.solana.com/SKILL.md",
        "Base URL: https://sdp-api-devnet.solana.com.",
        "https://sdp-api-devnet.solana.com/openapi.json",
      ].join("\n")
    );
  });

  it("keeps dashboard pages and other hosts canonical", () => {
    const text = [
      "https://platform.solana.com/dashboard/go-to-mainnet",
      "https://platform.solana.com/docsearch",
      "https://sdp-api.solana.com.example/v1",
      "https://sdp-api.solana.com-mirror/v1",
    ].join("\n");
    assert.equal(toDeploymentUrls(text, devnet), text);
  });

  it("keeps a URL in inline code, where a page names one environment's host", () => {
    const text = [
      "| `production` | mainnet | `https://sdp-api.solana.com` |",
      "Point it at `https://sdp-api.solana.com` instead.",
    ].join("\n");
    assert.equal(toDeploymentUrls(text, devnet), text);
  });

  it("rewrites fenced code, template literals included", () => {
    const text = [
      "Call `https://sdp-api.solana.com` on mainnet.",
      "```ts",
      "const url = `https://sdp-api.solana.com/v1/wallets`;",
      "```",
      "  ~~~bash",
      "  curl https://sdp-api.solana.com/v1/wallets",
      "  ~~~",
    ].join("\n");
    assert.equal(
      toDeploymentUrls(text, devnet),
      [
        "Call `https://sdp-api.solana.com` on mainnet.",
        "```ts",
        "const url = `https://sdp-api-devnet.solana.com/v1/wallets`;",
        "```",
        "  ~~~bash",
        "  curl https://sdp-api-devnet.solana.com/v1/wallets",
        "  ~~~",
      ].join("\n")
    );
  });

  it("rewrites every URL in one code block's contents or one link", () => {
    const code = "fetch(`https://sdp-api.solana.com/v1/wallets`)";
    assert.equal(
      toDeploymentUrls(code, devnet, { raw: true }),
      "fetch(`https://sdp-api-devnet.solana.com/v1/wallets`)"
    );
  });

  it("serves the docs under /docs when the docs URL is an origin", () => {
    const local = { docsUrl: "http://localhost:3001", apiUrl: "http://localhost:8787" };
    assert.equal(
      toDeploymentUrls(
        "https://platform.solana.com/docs.md https://platform.solana.com/llms.txt",
        local
      ),
      "http://localhost:3001/docs.md http://localhost:3001/docs/ai/llms.txt"
    );
  });

  it("ignores a malformed deployment URL", () => {
    const text = `${DEFAULT_SDP_API_URL}/v1`;
    assert.equal(toDeploymentUrls(text, { docsUrl: "not a url", apiUrl: "ftp://x" }), text);
  });
});

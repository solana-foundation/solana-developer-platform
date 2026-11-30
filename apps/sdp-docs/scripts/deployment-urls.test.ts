import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SDP_API_URL, DEFAULT_SDP_DOCS_URL, toDeploymentUrls } from "@sdp/types/site";

const devnet = {
  docsUrl: "https://platform-devnet.solana.com/docs",
  apiUrl: "https://api-devnet.solana.com",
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
      "Base URL `https://api.solana.com`.",
      "https://api.solana.com/openapi.json",
    ].join("\n");
    assert.equal(
      toDeploymentUrls(text, devnet),
      [
        "https://platform-devnet.solana.com/docs.md",
        "https://platform-devnet.solana.com/docs/earn.md",
        "https://platform-devnet.solana.com/docs/ai/llms.txt",
        "https://platform-devnet.solana.com/docs/ai/llms.txt",
        "https://platform-devnet.solana.com/SKILL.md",
        "Base URL `https://api-devnet.solana.com`.",
        "https://api-devnet.solana.com/openapi.json",
      ].join("\n")
    );
  });

  it("keeps dashboard pages and other hosts canonical", () => {
    const text = [
      "https://platform.solana.com/dashboard/go-to-mainnet",
      "https://platform.solana.com/docsearch",
      "https://api.solana.com.example/v1",
      "https://api.solana.com-mirror/v1",
    ].join("\n");
    assert.equal(toDeploymentUrls(text, devnet), text);
  });

  it("ignores a malformed deployment URL", () => {
    const text = `${DEFAULT_SDP_API_URL}/v1`;
    assert.equal(toDeploymentUrls(text, { docsUrl: "not a url", apiUrl: "ftp://x" }), text);
  });
});

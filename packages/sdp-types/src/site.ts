export const DEFAULT_SDP_WEB_URL = "https://platform.solana.com";
/**
 * The hosted sandbox: SDP on devnet, open to everyone. A deployment that serves mainnet only links
 * here when its `sandbox-on-beta` flag is on.
 */
export const DEFAULT_SDP_SANDBOX_WEB_URL = "https://platform-devnet.solana.com";
export const DEFAULT_SDP_DOCS_URL = `${DEFAULT_SDP_WEB_URL}/docs`;
/** The SDP Terms of Use (`SDP_TERMS`), a public page of the dashboard app. */
export const SDP_TERMS_PATH = "/terms";
export const DEFAULT_SDP_TERMS_URL = `${DEFAULT_SDP_WEB_URL}${SDP_TERMS_PATH}`;
export const DEFAULT_SDP_API_URL = "https://sdp-api.solana.com";
/**
 * The production API's host before sdp-api.solana.com. It serves the same API only while callers
 * and provider webhooks move off it; it is then removed and handed back, with this constant.
 */
export const LEGACY_SDP_API_URL = "https://api.solana.com";
/** The docs page that guides agents and AI systems, as a slug under the docs URL. */
export const SDP_AI_GUIDE_DOCS_SLUG = "reference/docs-for-ai";
export const DEFAULT_SDP_AI_GUIDE_URL = `${DEFAULT_SDP_DOCS_URL}/${SDP_AI_GUIDE_DOCS_SLUG}`;
export const DEFAULT_SDP_AI_LLMS_URL = `${DEFAULT_SDP_DOCS_URL}/ai/llms.txt`;
export const DEFAULT_SDP_AI_LLMS_FULL_URL = `${DEFAULT_SDP_DOCS_URL}/ai/llms-full.txt`;
export const SDP_GITHUB_REPO_URL = "https://github.com/solana-foundation/solana-developer-platform";
export const SDP_GITHUB_REPO_BLOB_MAIN_URL = `${SDP_GITHUB_REPO_URL}/blob/main`;
export const SDP_GITHUB_REPO_RAW_MAIN_URL = `${SDP_GITHUB_REPO_URL}/raw/main`;
export const SDP_AGENTS_URL = `${SDP_GITHUB_REPO_BLOB_MAIN_URL}/AGENTS.md`;

export function getSdpDocsOrigin(url: string = DEFAULT_SDP_DOCS_URL): string {
  const match = /^https?:\/\/[^/]+/.exec(url);
  return match ? match[0] : url;
}

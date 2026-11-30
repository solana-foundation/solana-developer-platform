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
export const DEFAULT_SDP_API_URL = "https://api.solana.com";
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

/** The URLs one deployment serves: its docs (`…/docs`) and its API. */
export type SdpDeploymentUrls = { docsUrl: string; apiUrl: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Agent-facing text (llms.txt, a page's Markdown, SKILL.md, the API's llms.txt) as one
 * deployment serves it. The text is written with production's URLs; a deployment on another
 * release channel (the devnet sandbox) points its docs, discovery files and API there instead,
 * so an agent that starts on that deployment keeps reading what it publishes. Dashboard pages
 * stay on production: only production serves Go to mainnet.
 *
 * @param text - Text written with the canonical URLs.
 * @param deployment - The serving deployment's docs URL and API URL.
 * @returns The text with this deployment's URLs, or unchanged on production.
 */
export function toDeploymentUrls(text: string, deployment: SdpDeploymentUrls): string {
  const docsOrigin = originOf(deployment.docsUrl);
  const docsPath =
    docsOrigin === null ? "" : new URL(deployment.docsUrl).pathname.replace(/\/+$/, "");
  const apiOrigin = originOf(deployment.apiUrl);
  const webOrigin = originOf(DEFAULT_SDP_WEB_URL);
  let result = text;
  if (docsOrigin !== null && `${docsOrigin}${docsPath}` !== DEFAULT_SDP_DOCS_URL) {
    // `…/docs`, `…/docs/page`, `…/docs.md`; never `…/docsfoo`.
    result = result.replace(
      new RegExp(`${escapeRegExp(DEFAULT_SDP_DOCS_URL)}(?![\\w-])`, "g"),
      `${docsOrigin}${docsPath}`
    );
    // The discovery files the dashboard serves at its root, at the paths the docs app serves
    // them on any deployment (a docs preview has no dashboard in front of it).
    const rootFiles: Record<string, string> = {
      "SKILL.md": `${docsOrigin}/SKILL.md`,
      "llms.txt": `${docsOrigin}${docsPath}/ai/llms.txt`,
      "llms-full.txt": `${docsOrigin}${docsPath}/ai/llms-full.txt`,
    };
    result = result.replace(
      new RegExp(
        `${escapeRegExp(`${webOrigin}/`)}(SKILL\\.md|llms\\.txt|llms-full\\.txt)(?![\\w.-])`,
        "g"
      ),
      (match, file: string) => rootFiles[file] ?? match
    );
  }
  if (apiOrigin !== null && apiOrigin !== DEFAULT_SDP_API_URL) {
    // A host boundary, so `https://api.solana.com.evil` never matches.
    result = result.replace(
      new RegExp(`${escapeRegExp(DEFAULT_SDP_API_URL)}(?![\\w-]|\\.\\w)`, "g"),
      apiOrigin
    );
  }
  return result;
}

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
export const DEFAULT_SDP_SANDBOX_API_URL = "https://sdp-api-devnet.solana.com";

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

/** Fill a missing hosted URL from its partner, independently of the release channel. */
export function resolveSdpDeploymentUrls({
  docsUrl,
  apiUrl,
}: Partial<SdpDeploymentUrls>): SdpDeploymentUrls {
  const sandbox =
    (apiUrl && originOf(apiUrl) === DEFAULT_SDP_SANDBOX_API_URL) ||
    (docsUrl && originOf(docsUrl) === DEFAULT_SDP_SANDBOX_WEB_URL);
  return {
    docsUrl: docsUrl || (sandbox ? `${DEFAULT_SDP_SANDBOX_WEB_URL}/docs` : DEFAULT_SDP_DOCS_URL),
    apiUrl: apiUrl || (sandbox ? DEFAULT_SDP_SANDBOX_API_URL : DEFAULT_SDP_API_URL),
  };
}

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

/** The discovery files the dashboard serves at its root. */
const ROOT_DISCOVERY_FILES = ["SKILL.md", "llms.txt", "llms-full.txt"] as const;
type RootDiscoveryFile = (typeof ROOT_DISCOVERY_FILES)[number];

function isRootDiscoveryFile(file: string): file is RootDiscoveryFile {
  return (ROOT_DISCOVERY_FILES as readonly string[]).includes(file);
}

/**
 * A deployment's docs URL: its origin and the docs path. The docs app serves every page under
 * `/docs`, so an origin-only setting (a local `http://localhost:3001`) means `/docs` too.
 */
function docsBaseOf(docsUrl: string): string | null {
  const origin = originOf(docsUrl);
  if (origin === null) return null;
  const path = new URL(docsUrl).pathname.replace(/\/+$/, "");
  return `${origin}${path === "" ? "/docs" : path}`;
}

/** Inline code spans and fenced code blocks, in the order they appear. */
const CODE = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[^\S\n]*$|`[^`\n]+`/gm;

/**
 * Runs `rewrite` over the text outside inline code. An inline code span names one
 * environment's URL on purpose (the environments table, Go to mainnet's production host), so
 * it keeps it; a fenced block is a request to run against this deployment, so it is rewritten.
 */
function outsideInlineCode(text: string, rewrite: (part: string) => string): string {
  let result = "";
  let last = 0;
  for (const match of text.matchAll(CODE)) {
    const index = match.index ?? 0;
    result += rewrite(text.slice(last, index));
    // A fence captures its marker; an inline code span captures nothing.
    result += match[1] === undefined ? match[0] : rewrite(match[0]);
    last = index + match[0].length;
  }
  return result + rewrite(text.slice(last));
}

/**
 * Agent-facing text (llms.txt, a page's Markdown, SKILL.md, the API's llms.txt) as one
 * deployment serves it. The text is written with production's URLs; a deployment on another
 * release channel (the devnet sandbox) points its docs, discovery files and API there instead,
 * so an agent that starts on that deployment keeps reading what it publishes. Dashboard pages
 * stay on production (only production serves Go to mainnet), and so does a URL in inline code,
 * where a page names one environment's host.
 *
 * @param text - Text written with the canonical URLs.
 * @param deployment - The serving deployment's docs URL and API URL.
 * @param options.raw - The text is one code block's contents or one link's URL, not Markdown:
 *   every URL in it is rewritten (backticks in code are template literals, not code spans).
 * @returns The text with this deployment's URLs, or unchanged on production.
 */
export function toDeploymentUrls(
  text: string,
  deployment: SdpDeploymentUrls,
  options: { raw?: boolean } = {}
): string {
  const docsBase = docsBaseOf(deployment.docsUrl);
  const docsOrigin = originOf(deployment.docsUrl);
  const apiOrigin = originOf(deployment.apiUrl);
  const rewrites: ((part: string) => string)[] = [];
  if (docsBase !== null && docsOrigin !== null && docsBase !== DEFAULT_SDP_DOCS_URL) {
    // `…/docs`, `…/docs/page`, `…/docs.md`; never `…/docsfoo`.
    const docsPattern = new RegExp(`${escapeRegExp(DEFAULT_SDP_DOCS_URL)}(?![\\w-])`, "g");
    // The root discovery files, at the paths the docs app serves them on any deployment (a docs
    // preview has no dashboard in front of it).
    const rootFiles = {
      "SKILL.md": `${docsOrigin}/SKILL.md`,
      "llms.txt": `${docsBase}/ai/llms.txt`,
      "llms-full.txt": `${docsBase}/ai/llms-full.txt`,
    } as const satisfies Record<RootDiscoveryFile, string>;
    const rootPattern = new RegExp(
      `${escapeRegExp(`${DEFAULT_SDP_WEB_URL}/`)}(SKILL\\.md|llms\\.txt|llms-full\\.txt)(?![\\w.-])`,
      "g"
    );
    rewrites.push((part) =>
      part
        .replace(docsPattern, docsBase)
        .replace(rootPattern, (match, file: string) =>
          isRootDiscoveryFile(file) ? rootFiles[file] : match
        )
    );
  }
  if (apiOrigin !== null && apiOrigin !== DEFAULT_SDP_API_URL) {
    // A host boundary, so `https://sdp-api.solana.com.evil` never matches.
    const apiPattern = new RegExp(`${escapeRegExp(DEFAULT_SDP_API_URL)}(?![\\w-]|\\.\\w)`, "g");
    rewrites.push((part) => part.replace(apiPattern, apiOrigin));
  }
  const rewriteAll = (part: string) => rewrites.reduce((acc, rewrite) => rewrite(acc), part);
  if (rewrites.length === 0) return text;
  return options.raw ? rewriteAll(text) : outsideInlineCode(text, rewriteAll);
}

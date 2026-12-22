import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiDiscoveryDocumentSchema, renderLlmsTxt } from "@sdp/api-catalog/ai-discovery";
import { DEFAULT_SDP_SANDBOX_API_URL, DEFAULT_SDP_SANDBOX_WEB_URL } from "@sdp/types/site";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { DOCS_SKILL_NAME } from "@/lib/agent-setup";
import { expandDocsBlocks, stripMdxEsm } from "@/lib/docs-blocks";
import { DOCS_MODULES } from "@/lib/docs-catalog";
import {
  frontmatterOf,
  isModulePublished,
  isPageSourcePublished,
  pageGateOf,
} from "@/lib/release-channel";
import { canonicalSite, docsPageSlugOf } from "@/lib/site";
import {
  buildSections,
  type DocsMeta,
  type DocsPage,
  type DocsSection,
  EARN_KEY_PAGE_SLUGS,
  selectKeyPages,
} from "./lib/ai-resource-pages.js";

const {
  aiGuideUrl,
  aiLlmsFullUrl,
  aiLlmsUrl,
  apiOpenApiUrl,
  apiUrl,
  docsUrl,
  getDocsMarkdownUrl,
  getDocsPageUrl,
} = canonicalSite;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const docsContentDir = path.resolve(__dirname, "../content/docs");
const docsMetaPath = path.resolve(docsContentDir, "meta.json");
const publicDir = path.resolve(__dirname, "../public");
const llmsPath = path.resolve(publicDir, "llms.txt");
const llmsFullPath = path.resolve(publicDir, "llms-full.txt");
const openApiPath = path.resolve(__dirname, "../../sdp-api/generated/openapi.json");
// The same skill twice: public/ is what the docs serve at /SKILL.md, and the repo's skills/
// is what `npx skills add` installs. The docs image never sees the second copy.
const skillPaths = [
  path.resolve(publicDir, "SKILL.md"),
  path.resolve(__dirname, `../../../skills/${DOCS_SKILL_NAME}/SKILL.md`),
];

// The llms files describe only what this build's release channel publishes.

// One capability line per published module, from the same catalog as the
// AI guide's <ModuleCapabilities /> block.
const FEATURE_SUMMARY = DOCS_MODULES.filter(
  (entry) => entry.module === "core" || isModulePublished(entry.module)
).map((entry) => entry.capability);

const KEY_PAGE_SLUGS = [
  "introduction",
  "guides/setup-organization",
  "guides/setup-wallets",
  "guides/go-to-mainnet",
  "developing-with-sdp/manage-api-keys",
  "tokens/tokenize-an-asset",
  "tokens/create-a-token",
  "tokens/deploy-a-token",
  "tokens/mint-and-burn",
  "payments/index",
  "payments/send-basic-payment",
  "reference/issuance-token-types",
  "tutorials/end-to-end-payment-flow",
  "reference/provider-onboarding",
  "reference/docs-for-ai",
  "reference/conventions/index",
  "reference/postman-collection",
];

function stripMarkdownFormatting(value: string): string {
  return value.replace(/[`*_]/g, "").trim();
}

function stripMdxContent(source: string, where: string): string {
  let content = source.replace(/^---\n[\s\S]*?\n---\n?/, "");
  content = stripMdxEsm(content, where);
  return content.replace(/\n{3,}/g, "\n\n").trim();
}

const pageFrontmatterSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
});

/** A page's title and description, read as YAML: a generated value may be quoted. */
function parseFrontmatter(source: string): { title: string; description: string } {
  const match = source.match(/^---\n([\s\S]*?)\n---\n?/);
  if (match?.[1] === undefined) return { title: "", description: "" };
  const { title, description } = pageFrontmatterSchema.parse(parseYaml(match[1]));
  return {
    title: title === undefined ? "" : stripMarkdownFormatting(title),
    description: description === undefined ? "" : stripMarkdownFormatting(description),
  };
}

async function listFiles(dirPath: string): Promise<string[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        return listFiles(fullPath);
      }
      return [fullPath];
    })
  );

  return nested.flat();
}

function toPageSlug(filePath: string): string {
  return docsPageSlugOf(path.relative(docsContentDir, filePath).replace(/\\/g, "/"));
}

/** Pages a `module:` tag leaves out of this release channel. */
const excludedSlugs = new Set<string>();

async function loadPages(): Promise<Map<string, DocsPage>> {
  const files = await listFiles(docsContentDir);
  const mdxFiles = files.filter((filePath) => filePath.endsWith(".mdx"));
  const pages = new Map<string, DocsPage>();

  const sources = await Promise.all(
    mdxFiles.map(async (filePath) => ({ filePath, raw: await fs.readFile(filePath, "utf8") }))
  );

  for (const { filePath, raw } of sources) {
    const slug = toPageSlug(filePath);
    if (!isPageSourcePublished(raw, filePath)) {
      excludedSlugs.add(slug);
      continue;
    }
    const source = expandDocsBlocks(raw, filePath);
    const { title, description } = parseFrontmatter(source);

    pages.set(slug, {
      slug,
      title: title || slug.split("/").at(-1)?.replace(/-/g, " ") || slug,
      description,
      url: getDocsPageUrl(slug),
      content: stripMdxContent(source, filePath),
      shared: pageGateOf(frontmatterOf(raw, filePath).data, filePath) === undefined,
    });
  }

  return pages;
}

async function loadMeta(): Promise<DocsMeta> {
  const json = await fs.readFile(docsMetaPath, "utf8");
  return JSON.parse(json) as DocsMeta;
}

async function loadFolderMetas(): Promise<Map<string, DocsMeta>> {
  const result = new Map<string, DocsMeta>();

  async function walk(dirPath: string): Promise<void> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory()) return;
        const subDir = path.join(dirPath, entry.name);
        try {
          const json = await fs.readFile(path.join(subDir, "meta.json"), "utf8");
          const rel = path.relative(docsContentDir, subDir).replace(/\\/g, "/");
          result.set(rel, JSON.parse(json) as DocsMeta);
        } catch {
          // folder without meta.json — skip
        }
        await walk(subDir);
      })
    );
  }

  await walk(docsContentDir);
  return result;
}

/**
 * The API reference pages `generate:api` wrote for this release channel, in its
 * order. They come from the channel's public OpenAPI document, so no module gate
 * applies to them.
 */
function apiReferenceSlugs(folderMetas: Map<string, DocsMeta>): string[] {
  const pages = folderMetas.get("reference/api")?.pages;
  if (!pages) {
    throw new Error('Missing content/docs/reference/api/meta.json; run "pnpm generate:api" first');
  }
  // The directory first, then each family; a family is a folder whose table is its index.
  return [
    "reference/api/index",
    ...pages.map((page) =>
      folderMetas.has(`reference/api/${page}`)
        ? `reference/api/${page}/index`
        : `reference/api/${page}`
    ),
  ];
}

function buildKeyPages(
  pages: Map<string, DocsPage>,
  folderMetas: Map<string, DocsMeta>
): DocsPage[] {
  const guides = KEY_PAGE_SLUGS.filter((slug) => !excludedSlugs.has(slug));
  // Drafts outside content/docs never become required build inputs.
  return selectKeyPages(pages, [...guides, ...apiReferenceSlugs(folderMetas)], EARN_KEY_PAGE_SLUGS);
}

async function loadAiDiscoveryDocument() {
  const source = await fs.readFile(openApiPath, "utf8");
  const parsed: unknown = JSON.parse(source);
  return aiDiscoveryDocumentSchema.parse(parsed);
}

function renderPageFull(page: DocsPage): string {
  const parts: string[] = [`### ${page.title}`, `Source: ${page.url}`];
  if (page.description) parts.push(``, `> ${page.description}`);
  if (page.content) parts.push(``, page.content);
  return parts.join("\n");
}

function renderSectionFull(section: DocsSection): string {
  const pages = section.pages.map(renderPageFull).join("\n\n---\n\n");
  return `## ${section.title}\n\n${pages}`;
}

function renderLlmsFull(sections: DocsSection[]): string {
  return [
    "# Solana Developer Platform",
    "",
    "> Full public documentation for Solana Developer Platform — all page content for AI and agent ingestion.",
    "",
    "## Canonical URLs",
    `- Docs: ${docsUrl}`,
    `- API: ${apiUrl}`,
    `- API reference: ${getDocsPageUrl("reference/api")}`,
    `- OpenAPI: ${apiOpenApiUrl}`,
    `- AI guide: ${aiGuideUrl}`,
    "",
    sections.map(renderSectionFull).join("\n\n---\n\n"),
    "",
    "## Notes",
    "- Generated from docs source. Hidden or internal-only APIs are intentionally excluded.",
    "",
  ].join("\n");
}

/**
 * A page the skill links, as its Markdown URL. It must be a shared page, so the skill reads
 * the same on every release channel: the repo copy is built at experimental and installed
 * against any deployment.
 */
function skillLink(pages: Map<string, DocsPage>, slug: string, label?: string): string {
  const page = pages.get(slug);
  if (!page?.shared) {
    throw new Error(`SKILL.md links "${slug}", which is not a shared docs page`);
  }
  return `[${label ?? page.title}](${getDocsMarkdownUrl(slug)})`;
}

/**
 * The read-only docs skill. It names no module (the published ones are in llms.txt), so one
 * copy is right for every release channel.
 */
function renderSkill(pages: Map<string, DocsPage>): string {
  const overview = (label: string) => skillLink(pages, "developing-with-sdp/index", label);
  const authentication = skillLink(pages, "developing-with-sdp/authentication");
  return [
    "---",
    `name: ${DOCS_SKILL_NAME}`,
    "description: Answer questions and write code for Solana Developer Platform (SDP) from its public docs and OpenAPI contract. Use when building against the SDP REST API, or when asked how SDP environments, API keys, idempotency or transaction signing work.",
    "---",
    "",
    "# Solana Developer Platform docs",
    "",
    "Read the published SDP docs before you answer or write code. This skill only reads: it never calls the SDP API or handles an API key, and the user runs every request with their own key.",
    "",
    "## Where to read",
    "",
    "Match the docs and API to the user's project. The installed copy links to production by default. For another deployment, read its `/SKILL.md` and follow its links throughout.",
    "",
    "| Project | Docs index | OpenAPI |",
    "| --- | --- | --- |",
    `| Sandbox (devnet) | \`${DEFAULT_SDP_SANDBOX_WEB_URL}/docs.md\` | \`${DEFAULT_SDP_SANDBOX_API_URL}/openapi.json\` |`,
    `| Production (mainnet-beta) | \`${getDocsMarkdownUrl("")}\` | \`${apiOpenApiUrl}\` |`,
    "",
    `- [Docs index](${getDocsMarkdownUrl("")}): every published page, with a line on each. Find the page for the task here.`,
    `- [llms.txt](${aiLlmsUrl}): the key pages and the API reference.`,
    `- Any docs page as Markdown: add \`.md\` to its URL, as in ${getDocsMarkdownUrl("developing-with-sdp/idempotency")}.`,
    `- [llms-full.txt](${aiLlmsFullUrl}): every page in one file.`,
    `- [OpenAPI](${apiOpenApiUrl}): every public route, field and error code. Take paths, fields and enum values from it, never from memory.`,
    "",
    "The sandbox can publish routes that production doesn't offer yet. Use only the pages and operations published by the user's deployment. Never infer them from SDP's source code.",
    "",
    "## Grounding rules",
    "",
    `1. **The project picks the network.** Use the API host and key for the same environment. A key belongs to one project and its format doesn't indicate the network. To go live, check the production spec and switch both the API URL and the key. ${overview("Environments")}`,
    `2. **Keys hold explicit grants.** Every route performs one action, \`module.verb\`, and a key may call it only when it holds that action: there are no roles and no wildcards. \`manage\` and \`execute\` include the same module's \`read\`, and nothing else implies another action. A missing grant is \`403 INSUFFICIENT_PERMISSIONS\`, with \`error.details.action\` naming it. A key never administers keys, members, the organization or projects, and its wallet scope limits which custody wallets SDP signs with for it. ${skillLink(pages, "developing-with-sdp/manage-api-keys")}, ${authentication}`,
    `3. **Send an \`Idempotency-Key\` on every mutation that accepts one.** Routes that move money require it (\`400 IDEMPOTENCY_KEY_REQUIRED\`). Make one key per logical operation, store it before the first send and reuse it on every retry; a new operation gets a new key. A different request under the same key is \`422 IDEMPOTENCY_KEY_REUSED\`, and \`409 IDEMPOTENCY_KEY_IN_FLIGHT\` means wait, then retry with the same key. To learn an outcome, read the resource with \`GET\`: never resend a request to find out. ${skillLink(pages, "developing-with-sdp/idempotency")}`,
    `4. **Check who signs.** Execute uses a custody wallet. SDP or the provider submits the transaction. For an unsigned transaction, follow the endpoint's signing and submission instructions. Sign the original message before its blockhash expires. If the outcome is uncertain, check the status before preparing a replacement. ${overview("Execution model")}`,
    "",
    "## API basics",
    "",
    "- Use `servers[0].url` from the target deployment's OpenAPI document. Send the matching key as `Authorization: Bearer <key>`.",
    "- `Idempotent-Replayed: true` marks a saved or recovered answer. When present, `Retry-After` is a delay in seconds and `X-RateLimit-Reset` is a Unix timestamp in seconds.",
    '- A success wraps its payload as `{ "data": ..., "meta": { "requestId": ... } }`, and an error is `{ "error": { "code": ..., "message": ... } }`. Branch on `error.code`, and quote `meta.requestId` when reporting a problem.',
    "- Keep the key out of code, prompts and logs: read it from an environment variable such as `SDP_API_KEY`.",
    "",
  ].join("\n");
}

async function writeFileIfChanged(filePath: string, content: string): Promise<void> {
  const normalized = `${content.trim()}\n`;
  const existing = await fs.readFile(filePath, "utf8").catch(() => null);
  if (existing === normalized) {
    return;
  }
  await fs.writeFile(filePath, normalized, "utf8");
}

async function run(): Promise<void> {
  const [meta, pages, folderMetas, document] = await Promise.all([
    loadMeta(),
    loadPages(),
    loadFolderMetas(),
    loadAiDiscoveryDocument(),
  ]);
  const sections = buildSections(meta, pages, folderMetas, excludedSlugs);
  const keyPages = buildKeyPages(pages, folderMetas);

  const skill = renderSkill(pages);

  await Promise.all(
    [publicDir, ...skillPaths.map((skillPath) => path.dirname(skillPath))].map((dir) =>
      fs.mkdir(dir, { recursive: true })
    )
  );

  await Promise.all([
    writeFileIfChanged(
      llmsPath,
      renderLlmsTxt({
        audience: "docs",
        document,
        supportedSurfaces: FEATURE_SUMMARY,
        startHere: keyPages,
      })
    ),
    writeFileIfChanged(llmsFullPath, renderLlmsFull(sections)),
    ...skillPaths.map((skillPath) => writeFileIfChanged(skillPath, skill)),
  ]);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

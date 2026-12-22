import { existsSync, readFileSync } from "node:fs";
import type { ApiMethod } from "@sdp/api-catalog/reference";
import type { ManagedCustodyProvider } from "@sdp/types/custody";
import { toDeploymentUrls } from "@sdp/types/site";
import { embedSource } from "fumadocs-core/mdx-plugins/stringifier";
import type { Code, Parent, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { z } from "zod";
import generatedExamples from "@/generated/api-examples.json";
import { apiExampleOf, type GuideApiExamples, renderApiExample } from "./api-example";
import { classedSpan, layoutOperationFields } from "./api-reference-fields";
import { FACT_SEPARATOR } from "./api-reference-format";
import { developmentNoticeMarkdown } from "./development-notice";
import {
  type CustodyProviderEntry,
  DOCS_ACTION_MODULES,
  DOCS_CUSTODY_PROVIDERS,
  DOCS_MODULES,
  DOCS_RAMP_PROVIDERS,
  DOCS_TUTORIALS,
  type ModuleEntry,
  publishedRampProviderIds,
  ROTATE_PROVIDERS_TOKEN,
} from "./docs-catalog";
import {
  frontmatterOf,
  isGatePublished,
  isModulePublished,
  isPagePublished,
  type PublicSurface,
  publicSurface,
} from "./release-channel";
import { apiUrl, canonicalSite } from "./site";

/**
 * Generated blocks. A page about one module or provider carries `module:`,
 * `rampProvider:`, `custodyProvider:` or `byokCustodyProvider:` frontmatter. A shared page instead
 * places a block that lists what the build publishes:
 *
 * - `<ModuleTable />`: the modules, with what each does.
 * - `<ModuleCapabilities />`: one capability line per module (the AI guide).
 * - `<RampProviderMatrix />`: the ramp providers, each linking to its page.
 * - `<CustodyProviderTable />`: the custody providers, with what each is.
 * - `<CustodyProviderGuides />`: setup guides for published custody providers.
 * - `<WalletCreateRetryTable />`: the custody providers whose wallet create
 *   dedupes on the request id, and for how long.
 * - `<ApiKeyGrantsTable />`: the actions an API key can be granted, by module.
 * - `<RateLimitTable />`: the API's general limits with and without a key.
 * - `<MeteredQuotaTable />`: actor and organization quotas for Earn where published.
 * - `<TutorialLinks />`: tutorials available on this build.
 * - `<ApiExample operation="..." />`: a request from the public reference and
 *   snippet model.
 *
 * The catalog blocks render from docs-catalog.ts and the build's manifest;
 * `ApiExample` uses generated public API snippets. `remarkDocsBlocks` swaps the
 * text into the MDX tree before Fumadocs extracts headings and search text;
 * `expandDocsBlocks` swaps the same Markdown into raw MDX for the llms files,
 * the Markdown route and the link checker. Both use one string, so the page and
 * its text agree by construction.
 */

// Backslashes first, so an escaped pipe cannot be un-escaped by the cell text.
const escapeCell = (value: string) => value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.map(escapeCell).join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

const publishedModules = (surface: PublicSurface): ModuleEntry[] =>
  DOCS_MODULES.filter(
    (entry) => entry.module === "core" || isModulePublished(entry.module, surface)
  );

type CustodyCatalogRow = [ManagedCustodyProvider, CustodyProviderEntry];

// Object.entries widens the catalog's keys to string; matching each against the
// manifest's typed providers keeps the catalog's display order and the type.
const publishedCustodyProviderEntries = (surface: PublicSurface): CustodyCatalogRow[] =>
  Object.entries(DOCS_CUSTODY_PROVIDERS).flatMap(([key, entry]): CustodyCatalogRow[] => {
    const provider = surface.custodyProviders.find((id) => id === key);
    return provider && provider !== "local" ? [[provider, entry]] : [];
  });

/** A provider's guide when this build publishes it: a BYOK-only guide needs the channel's BYOK setup. */
const publishedGuide = (
  provider: ManagedCustodyProvider,
  { guide }: CustodyProviderEntry,
  surface: PublicSurface
): CustodyProviderEntry["guide"] =>
  guide && (guide.mode !== "byok" || surface.byokCustodyProviders.includes(provider))
    ? guide
    : undefined;

const BLOCKS = {
  ModuleTable: (surface) =>
    table(
      ["Module", "What it does"],
      publishedModules(surface)
        .filter((entry) => entry.module !== "core")
        .map((entry) => [`**${entry.name}**`, entry.summary])
    ),
  ModuleCapabilities: (surface) =>
    publishedModules(surface)
      .map((entry) => `- ${entry.capability}`)
      .join("\n"),
  TutorialLinks: (surface) =>
    DOCS_TUTORIALS.filter((entry) => !entry.module || isModulePublished(entry.module, surface))
      .map((entry) => `- [${entry.title}](${entry.href}): ${entry.description}`)
      .join("\n"),
  RampProviderMatrix: (surface) =>
    table(
      // Per-provider notes live on each provider's page; the matrix stays scannable.
      ["Provider", "Onramp", "Offramp", "Sandbox", "Delivery mode", "Best for"],
      DOCS_RAMP_PROVIDERS.filter((entry) =>
        isGatePublished({ rampProvider: entry.provider }, surface)
      ).map((entry) => [
        `[${entry.name}](/docs/payments/ramps-${entry.provider})`,
        entry.onramp,
        entry.offramp,
        entry.sandbox,
        `\`${entry.deliveryMode}\``,
        entry.bestFor,
      ])
    ),
  CustodyProviderTable: (surface) =>
    table(
      ["Provider", "Description"],
      publishedCustodyProviderEntries(surface).map(([provider, entry]) => {
        const guide = publishedGuide(provider, entry, surface);
        return [
          guide ? `**[${entry.name}](${guide.href})**` : `**${entry.name}**`,
          entry.description,
        ];
      })
    ),
  CustodyProviderGuides: (surface) =>
    publishedCustodyProviderEntries(surface)
      .flatMap(([provider, entry]) => {
        const guide = publishedGuide(provider, entry, surface);
        return guide ? [`- [${guide.title}](${guide.href}): ${guide.description}`] : [];
      })
      .join("\n"),
  WalletCreateRetryTable: ({ walletCreateDedupe }) =>
    table(
      ["Provider", "Wallets", "Same-key retry after a `5xx` returns the first wallet"],
      walletCreateDedupe.map(({ provider, mode, window }) => [
        `**${DOCS_CUSTODY_PROVIDERS[provider].name}**`,
        mode === "managed" ? "Managed (`provider`)" : "Custody Connection (`connectionId`)",
        window === "permanent" ? "Always" : "Within 24 hours of the first attempt",
      ])
    ),
  ApiKeyGrantsTable: (surface) =>
    table(
      ["Module", "Actions", "Covers"],
      // Modules in registry order, which the manifest keeps.
      surface.grantableActions.map(({ module, verbs }) => [
        `\`${module}\``,
        verbs.map((verb) => `\`${module}.${verb}\``).join(", "),
        DOCS_ACTION_MODULES[module],
      ])
    ),
  RateLimitTable: ({ rateLimits }) =>
    table(
      ["Caller", `Requests per ${windowLabel(rateLimits.windowSeconds)}`],
      [
        ["An API key", rateLimits.perApiKey.toLocaleString("en-US")],
        ["No API key, per IP address", rateLimits.unauthenticatedPerIp.toLocaleString("en-US")],
      ]
    ),
  MeteredQuotaTable: ({ rateLimits }) => {
    if (rateLimits.metered.length === 0) return "";
    return [
      "This table covers Earn operations only. Each row has its own pair of quotas. Operations in the same row share both limits.",
      table(
        [
          `Requests per ${windowLabel(rateLimits.windowSeconds)}`,
          "Per key or member",
          "Per organization",
        ],
        rateLimits.metered.map(({ operation, actorMax, orgMax }) => [
          operation,
          String(actorMax),
          String(orgMax),
        ])
      ),
    ].join("\n\n");
  },
} satisfies Record<string, (surface: PublicSurface) => string>;

/** A rate limit window's length as a table heading reads it: `minute`, or `30 seconds`. */
function windowLabel(seconds: number): string {
  return seconds === 60 ? "minute" : `${seconds} seconds`;
}

type BlockName = keyof typeof BLOCKS;

function isBlockName(name: string | null): name is BlockName {
  return name !== null && Object.hasOwn(BLOCKS, name);
}

/** A generated block's element and name, or undefined for any other node. */
function blockOf(node: RootContent, where: string): { name: BlockName } | undefined {
  if (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") return undefined;
  if (!isBlockName(node.name)) return undefined;
  if (node.type !== "mdxJsxFlowElement" || node.attributes.length > 0) {
    throw new Error(`${where}: <${node.name} /> stands on its own line and takes no attributes`);
  }
  return { name: node.name };
}

// Every API method, checked against the package's list by the compiler. source.config.ts loads
// this file without a TypeScript resolver, so workspace packages are imported for types only:
// Node cannot follow their extensionless imports. `@sdp/types/site` (through `./site`) has none.
const API_METHOD_NAMES = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
} as const satisfies Record<ApiMethod, true>;

const apiEndpointSchema = z.strictObject({
  method: z.custom<ApiMethod>(
    (value) => typeof value === "string" && Object.hasOwn(API_METHOD_NAMES, value)
  ),
  path: z.string().startsWith("/"),
});

/**
 * Components the API reference places (scripts/lib/api-reference-page.ts). Unlike a block, the
 * page renders the component itself (mdx-components.tsx); each one's text is what
 * `expandDocsBlocks` writes, in a code span, and what search indexes.
 */
const ELEMENTS = {
  ApiEndpoint: (attributes) => {
    const { method, path } = apiEndpointSchema.parse(attributes);
    return `${method} ${path}`;
  },
} satisfies Record<string, (attributes: Record<string, string>) => string>;

type ElementName = keyof typeof ELEMENTS;

function isElementName(name: string | null): name is ElementName {
  return name !== null && Object.hasOwn(ELEMENTS, name);
}

/**
 * Wrappers a page lays its Markdown out with. In Markdown each one goes and its content stays.
 * `<ApiFamilyList>` links the directory to family pages; `<ApiOperationTable>` links each
 * family's operations to their pages. Both link to `.md` pages in Markdown, so an agent reads
 * on in Markdown. The others only lay a page out: `<ActionLinks>` sets its links as chips, and
 * `<ApiOperation>` an operation's body beside its `<ApiPanel>` of samples.
 */
const WRAPPERS = {
  ApiFamilyList: "links",
  ApiOperationTable: "links",
  ActionLinks: "layout",
  ApiOperation: "layout",
  ApiPanel: "layout",
  EarnFlow: "layout",
  GuideCards: "layout",
  details: "layout",
  summary: "layout",
} as const satisfies Record<string, "links" | "layout">;

type Wrapper = {
  element: Extract<RootContent, { type: "mdxJsxFlowElement" | "mdxJsxTextElement" }>;
  kind: (typeof WRAPPERS)[keyof typeof WRAPPERS];
};

function isWrapperName(name: string | null): name is keyof typeof WRAPPERS {
  return name !== null && Object.hasOwn(WRAPPERS, name);
}

/** The wrapper a node is, with its kind, or undefined for any other node. */
function wrapperOf(node: RootContent, where: string): Wrapper | undefined {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    !isWrapperName(node.name)
  ) {
    return undefined;
  }
  if (node.attributes.length > 0) throw new Error(`${where}: <${node.name}> takes no attributes`);
  return { element: node, kind: WRAPPERS[node.name] };
}

/** Every link inside a node, however deep. */
function linksIn(node: RootContent): Extract<RootContent, { type: "link" }>[] {
  if (node.type === "link") return [node];
  return "children" in node ? node.children.flatMap(linksIn) : [];
}

/**
 * A wrapper's Markdown, as edits to its source: its tags go, and in a `links` wrapper each link
 * gains `.md`. The caller walks its content like the page's own.
 */
function unwrap(
  { element, kind }: Wrapper,
  source: string,
  where: string
): { start: number; end: number; markdown: string }[] {
  const span = spanOf(element, where);
  const [first] = element.children;
  const last = element.children.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error(`${where}: <${element.name}> holds nothing`);
  }
  const tags = [
    { start: span.start, end: spanOf(first, where).start, markdown: "" },
    { start: spanOf(last, where).end, end: span.end, markdown: "" },
  ];
  if (kind === "layout") return tags;
  const links = element.children.flatMap(linksIn).map((link) => {
    // Each entry links a docs page inline: `[Label](/docs/...)`.
    const linkSpan = spanOf(link, where);
    const text = source.slice(linkSpan.start, linkSpan.end);
    const target = `](${link.url})`;
    if (!/^\/docs\/[^#?]+$/.test(link.url) || !text.endsWith(target)) {
      throw new Error(`${where}: <${element.name}> links ${text}, not a docs page inline`);
    }
    return { ...linkSpan, markdown: `${text.slice(0, -target.length)}](${link.url}.md)` };
  });
  return [...tags, ...links];
}

/** A presentation label must be readable without evaluating MDX JavaScript. */
function stringLabel(
  node: Extract<RootContent, { type: "mdxJsxFlowElement" }>,
  name: string,
  where: string
): string | undefined {
  let label: string | undefined;
  for (const attribute of node.attributes) {
    if (attribute.type !== "mdxJsxAttribute") {
      throw new Error(`${where}: <${node.name}> cannot spread label attributes`);
    }
    if (attribute.name !== name) continue;
    if (label !== undefined) throw new Error(`${where}: <${node.name}> repeats ${name}`);
    if (typeof attribute.value !== "string" || attribute.value.trim() === "") {
      throw new Error(`${where}: <${node.name}> ${name} must be a non-empty string`);
    }
    label = attribute.value.replace(/\s+/g, " ").trim();
  }
  return label;
}

/** Escape a UI label as text; its Markdown must not create headings or links. */
function plainLabel(label: string): string {
  return label.replace(/[\\`*_[\]<>{}]/g, "\\$&");
}

/** Keep every tab and callout in Markdown, with labels and code in source order. */
function presentationEdits(
  node: RootContent,
  source: string,
  where: string
): { start: number; end: number; markdown: string }[] | undefined {
  if (node.type !== "mdxJsxFlowElement") return undefined;
  if (node.name !== "Tabs" && node.name !== "Tab" && node.name !== "Callout") return undefined;
  let label: string | undefined;
  if (node.name === "Tab") {
    label = stringLabel(node, "value", where);
    if (label === undefined) throw new Error(`${where}: <Tab> needs a string value`);
  } else if (node.name === "Callout") {
    const type = stringLabel(node, "type", where);
    const title = stringLabel(node, "title", where);
    label = title && type ? `${title} (${type})` : (title ?? type ?? "Note");
  }
  // Tabs' items/default/group expressions only control the UI; never evaluate them.
  const tags = unwrap({ element: node, kind: "layout" }, source, where);
  return tags.map((edit, index) => ({
    ...edit,
    markdown: index === 0 && label !== undefined ? `\n\n**${plainLabel(label)}**\n\n` : "\n\n",
  }));
}

/** A reference component's text, or undefined for any other node. */
function elementTextOf(node: RootContent, where: string): string | undefined {
  if (node.type !== "mdxJsxFlowElement" || !isElementName(node.name)) return undefined;
  const attributes: Record<string, string> = {};
  for (const attribute of node.attributes) {
    if (attribute.type !== "mdxJsxAttribute" || typeof attribute.value !== "string") {
      throw new Error(`${where}: <${node.name} /> takes string attributes only`);
    }
    attributes[attribute.name] = attribute.value;
  }
  if (node.children.length > 0) throw new Error(`${where}: <${node.name} /> takes no children`);
  return ELEMENTS[node.name](attributes);
}

/** A node's source offsets; the parser sets them on every node it produces. */
function spanOf(node: RootContent, where: string): { start: number; end: number } {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) {
    throw new Error(`${where}: a parsed ${node.type} node has no source position`);
  }
  return { start, end };
}

const parser = unified().use(remarkParse).use(remarkMdx).use(remarkGfm);
if (generatedExamples.releaseChannel !== publicSurface.releaseChannel) {
  throw new Error("Guide API examples and the public surface use different release channels");
}
const defaultExamples: GuideApiExamples = {
  ...generatedExamples,
  releaseChannel: publicSurface.releaseChannel,
};

function compiledPageData(file: Parameters<typeof embedSource>[0], where: string) {
  // Fumadocs passes the MDX body without its frontmatter to remark.
  const source =
    file.path && existsSync(file.path) ? readFileSync(file.path, "utf8") : String(file.value);
  return frontmatterOf(source, where).data;
}

function embedGuideExample(
  child: RootContent,
  file: Parameters<typeof embedSource>[0],
  where: string,
  examples: GuideApiExamples,
  surface: PublicSurface,
  pagePublished: boolean
): RootContent[] | undefined {
  const directive = apiExampleOf(child, where);
  if (directive === undefined) return undefined;
  const markdown = toThisDeploymentApi(
    renderApiExample(directive, examples, surface.releaseChannel, where, pagePublished)
  );
  if (markdown === "") return [];
  const content = parser.parse(markdown).children;
  embedSource(file, child, markdown, content);
  return content;
}

/**
 * Remark plugin for the Fumadocs MDX pipeline; source.config.ts runs it first. On a generated
 * reference page it also lays out what the page shows differently from its Markdown: an
 * operation's fields folded and its statuses as tabs (`layoutOperationFields`), and the nodes
 * `referenceNodes` restyles.
 */
export function remarkDocsBlocks(
  options: { surface?: PublicSurface; examples?: GuideApiExamples } = {}
) {
  const surface = options.surface ?? publicSurface;
  const examples = options.examples ?? defaultExamples;
  return (tree: Root, file: Parameters<typeof embedSource>[0]) => {
    const where = file.path ?? "MDX page";
    const pageData = compiledPageData(file, where);
    const pagePublished = isPagePublished(pageData, where, surface);
    const earnPage = pageData.module === "earn" || EARN_REFERENCE_PAGE.test(where);
    const referencePage = REFERENCE_PAGE.test(where);
    // Before the walk, so it reaches the fields inside the folds and tabs this adds.
    if (referencePage) layoutOperationFields(tree, where);
    const walk = (parent: Parent) => {
      parent.children = parent.children.flatMap((child) => {
        const block = blockOf(child, where);
        if (block) {
          // Fumadocs' search slices each node's Markdown from the page's source by position; the
          // block's nodes are positioned in its own Markdown, so that source is embedded.
          const markdown = BLOCKS[block.name](surface);
          const content = parser.parse(markdown).children;
          embedSource(file, child, markdown, content);
          return content;
        }
        const exampleContent = embedGuideExample(
          child,
          file,
          where,
          examples,
          surface,
          pagePublished
        );
        if (exampleContent !== undefined) return exampleContent;
        const elementText = elementTextOf(child, where);
        if (elementText !== undefined) {
          // Fumadocs' search (remark-structure) indexes `structuredData` in place of the element.
          child.data = {
            ...child.data,
            structuredData: { contents: [{ heading: undefined, content: elementText }] },
          };
          return [child];
        }
        pointAtThisDeployment(child, earnPage && pagePublished);
        const referenceContent = referencePage ? referenceNodes(child, parent) : undefined;
        if (referenceContent !== undefined) return referenceContent;
        if ("children" in child) walk(child);
        return [child];
      });
    };
    walk(tree);
  };
}

/**
 * A generated reference page's node as the page shows it, where the Markdown agents get keeps the
 * node as it is: a field's facts with their separators set apart, and a family table's method cell
 * as its badge.
 *
 * @param child - The node.
 * @param parent - The node that holds it.
 * @returns The nodes to show in its place, or undefined to leave it and walk its children.
 */
function referenceNodes(child: RootContent, parent: Parent): RootContent[] | undefined {
  if (child.type === "text" && child.value.includes(FACT_SEPARATOR)) {
    return spacedFacts(child.value);
  }
  if (
    parent.type === "tableCell" &&
    child.type === "inlineCode" &&
    Object.hasOwn(API_METHOD_NAMES, child.value)
  ) {
    return [methodBadge(child.value)];
  }
  return undefined;
}

/**
 * Text as the page shows it: calling this deployment's API. Docs links keep their canonical host
 * in the page; the `.md` route and the llms files rewrite those too.
 */
function toThisDeploymentApi(text: string, options: { raw?: boolean } = {}): string {
  return toDeploymentUrls(text, { docsUrl: canonicalSite.docsUrl, apiUrl }, options);
}

/** A code block or link as the page shows it; other nodes stay as they are. */
function pointAtThisDeployment(node: RootContent, searchable: boolean): void {
  if (node.type === "code") prepareCode(node, searchable);
  else if (node.type === "link") node.url = toThisDeploymentApi(node.url, { raw: true });
}

/**
 * A code block as the page shows it: calling this deployment's API (beta docs show api-devnet) where
 * the Markdown agents get and the llms files keep the canonical host, and, on a published Earn
 * page, searchable by its identifiers.
 *
 * @param code - The code block, changed in place.
 * @param searchable - Whether search indexes the code (a published Earn page).
 */
function prepareCode(code: Code, searchable: boolean): void {
  code.value = toThisDeploymentApi(code.value, { raw: true });
  if (!searchable) return;
  // Code identifiers are useful Earn queries too. Fumadocs keeps the enclosing heading, so a hit
  // opens the correct stage or example.
  code.data = {
    ...code.data,
    structuredData: { contents: [{ heading: undefined, content: code.value }] },
  };
}

/** The generated API reference's pages. */
const REFERENCE_PAGE = /[\\/]content[\\/]docs[\\/]reference[\\/]api[\\/]/;
const EARN_REFERENCE_PAGE = /(?:^|[\\/])reference[\\/]api[\\/]earn[\\/]/;

/**
 * Text with its fact separators as spans, so the page can give the dots room (globals.css). The
 * Markdown agents get keeps ` · `.
 */
function spacedFacts(value: string): RootContent[] {
  return value.split(FACT_SEPARATOR).flatMap((part, index): RootContent[] => {
    const text: RootContent[] = part === "" ? [] : [{ type: "text", value: part }];
    if (index === 0) return text;
    return [
      { type: "text", value: " " },
      classedSpan("launch-api-separator", [{ type: "text", value: "·" }]),
      { type: "text", value: " " },
      ...text,
    ];
  });
}

/**
 * A family table's method cell as the badge the operation's page leads with (`ApiEndpoint`), in
 * its method's colour. The Markdown agents get keeps the code span.
 */
function methodBadge(method: string): RootContent {
  return classedSpan("launch-api-method", [{ type: "text", value: method }], {
    "data-method": method,
  });
}

/**
 * Markdown without the page's ESM `import` and `export` statements, for the Markdown route and
 * the llms files. The parser finds them, so a line in a code fence that starts with `import` (a
 * Python sample's `import os, requests`) stays.
 */
export function stripMdxEsm(markdown: string, where: string): string {
  const statements = parser
    .parse(markdown)
    .children.filter((node) => node.type === "mdxjsEsm")
    .map((node) => spanOf(node, where));
  let result = markdown;
  for (const span of statements.sort((left, right) => right.start - left.start)) {
    result = result.slice(0, span.start) + result.slice(span.end);
  }
  return result;
}

/** Expands generated blocks and makes presentation wrappers readable as Markdown. */
export function expandDocsBlocks(
  source: string,
  where: string,
  options: { surface?: PublicSurface; examples?: GuideApiExamples } = {}
): string {
  const surface = options.surface ?? publicSurface;
  const examples = options.examples ?? defaultExamples;
  // Frontmatter is not MDX; blank it (keeping offsets) for the parse.
  const { raw, data } = frontmatterOf(source, where);
  const pagePublished = isPagePublished(data, where, surface);
  const tree = parser.parse(raw.replace(/[^\n]/g, " ") + source.slice(raw.length));
  const blocks: { start: number; end: number; markdown: string }[] = [];
  const [leadProvider] = publishedRampProviderIds(surface.rampProviders);
  const walk = (parent: Parent) => {
    for (const child of parent.children) {
      const block = blockOf(child, where);
      const example = apiExampleOf(child, where);
      const elementText = elementTextOf(child, where);
      const wrapper = wrapperOf(child, where);
      const presentation = presentationEdits(child, source, where);
      if (child.type === "code" && child.meta?.includes("rotate-providers") && leadProvider) {
        // The page rotates this fence's provider; text names the first published one.
        const span = spanOf(child, where);
        const markdown = source
          .slice(span.start, span.end)
          .replaceAll(ROTATE_PROVIDERS_TOKEN, `"${leadProvider}"`);
        blocks.push({ ...span, markdown });
      } else if (block) {
        blocks.push({ ...spanOf(child, where), markdown: BLOCKS[block.name](surface) });
      } else if (example) {
        blocks.push({
          ...spanOf(child, where),
          markdown: renderApiExample(
            example,
            examples,
            surface.releaseChannel,
            where,
            pagePublished
          ),
        });
      } else if (elementText !== undefined) {
        blocks.push({ ...spanOf(child, where), markdown: `\`${elementText}\`` });
      } else if (wrapper !== undefined) {
        // Its content is the page's own Markdown, with its own components and wrappers.
        blocks.push(...unwrap(wrapper, source, where));
        walk(wrapper.element);
      } else if (presentation !== undefined) {
        blocks.push(...presentation);
        if ("children" in child) walk(child);
      } else if ("children" in child) {
        walk(child);
      }
    }
  };
  walk(tree);
  let result = source;
  for (const block of blocks.sort((left, right) => right.start - left.start)) {
    result = result.slice(0, block.start) + block.markdown + result.slice(block.end);
  }
  if (data.module === "earn" || EARN_REFERENCE_PAGE.test(where)) {
    const notice = developmentNoticeMarkdown("Earn");
    const body = result.slice(raw.length).trimStart();
    if (!body.startsWith(notice)) result = `${raw}\n${notice}\n\n${body}`;
  }
  return result;
}

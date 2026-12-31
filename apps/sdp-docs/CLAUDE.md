# sdp-docs — Design System & Page Guidelines

## Stack

- **Next.js 16** (App Router) + **Fumadocs** (`fumadocs-core`, `fumadocs-ui`) for the docs framework
- **Tailwind v4**, imported at the top of `src/app/globals.css`; `dark:` follows the `.dark` class the theme switch sets
- **`@sdp/design-tokens`** for every color, type size, radius, control height, motion value and font, so the docs match the dashboard's design. `globals.css` imports `tokens.css` and `theme.css`
- **Custom CSS** in `src/app/globals.css`: shell classes use `launch-docs-*`; home sections use `launch-home-*`
- **Lucide React** for icons
- **Docker image**: `Dockerfile.dockerignore` drops `packages/*` except an allowlist, so a new workspace dependency needs its own `!packages/<name>` line (and its `COPY` lines in the `Dockerfile`), or the image build fails with `not found`

---

## Fonts

`src/app/layout.tsx` loads the design's faces from `packages/sdp-design-tokens/src/assets/fonts` with `next/font/local`, as sdp-web does, under the variable names `tokens.css` reads:

| Variable      | Font                                           | Usage                                 |
| ------------- | ---------------------------------------------- | ------------------------------------- |
| `--font-sans` | Season Sans 400 and 500 (`--font-season-sans`) | All text: body, headings, nav, labels |
| `--font-mono` | Geist Mono, variable (`--font-geist-mono`)     | Inline code, code blocks              |

Season Sans ships 400 and 500 only, so cap `font-weight` at 500. `html` sets `font-synthesis-weight: none` so the browser never fakes a bold, and `strong`, `b` and `th` are 500 inside `.sdp-docs-shell`.

---

## Color Tokens

The docs keep no palette of their own: read the tokens from `packages/sdp-design-tokens/src/tokens.css`. Light values sit on `:root` and dark on `:root.dark`, so one rule covers both modes. Never hardcode a color; a missing token goes in the package.

| Token                                           | Use for                                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| `--paper`                                       | page background                                                            |
| `--paper-side`                                  | sidebar                                                                    |
| `--paper-card`                                  | cards, tables, popovers                                                    |
| `--paper-tile`                                  | table headers, badges, muted fills                                         |
| `--ink`                                         | headings, links, strong text, the active nav item                          |
| `--ink-secondary`                               | body text, nav items, breadcrumbs                                          |
| `--ink-tertiary`                                | captions, section labels, icons, list markers, link underlines             |
| `--rule` / `--rule-strong` / `--rule-faint`     | default borders / emphasis (step chips, blockquotes) / hairline separators |
| `--wash` / `--wash-strong` / `--wash-strongest` | hover fill / active nav item and inline code / pressed or selected         |
| `--chip` + `--chip-ring`                        | raised controls: sidebar actions, the `⌘K` keys, the mobile menu button    |
| `--positive`, `--critical`                      | status only (the Devnet dot, form errors)                                  |

### Fumadocs bridge tokens

Fumadocs components read `--color-fd-*` vars. One `:root` block in `globals.css` points them at the palette (`--color-fd-background: var(--paper)`, `--color-fd-card: var(--paper-card)`, …). Change colors in `@sdp/design-tokens`, never in the bridge.

### Motion

Transition durations and easing come from the package: `--motion-duration-fast` (120ms) for hover and press feedback, `--motion-duration-base` (180ms) for a small reveal, `--motion-duration-slow` (240ms) for a panel, with `--motion-ease-out`. They drop to 0ms under `prefers-reduced-motion`. Every transition in `globals.css` reads them; use them for new hover, press or reveal motion instead of a raw `ms` value.

---

## Layout Structure

```
<div class="sdp-docs-shell">           ← min-height 100vh, --paper bg
  <DocsSidebar />                      ← 320px fixed left, --paper-side bg
  <main class="launch-docs-main">      ← margin-left: 320px on desktop
    <div class="launch-docs-main-inner"> ← max-width 1120px (1240px at 1180px+), centered, padded
      {children}                       ← page renders breadcrumbs and content
    </div>
  </main>
</div>
```

### Breakpoints

| Breakpoint | Change                                                                    |
| ---------- | ------------------------------------------------------------------------- |
| `< 768px`  | Sidebar hidden, fixed menu button shown, content padded to start below it |
| `≥ 768px`  | Sidebar fixed visible, main gets `margin-left: 320px`, more padding       |
| `≥ 1180px` | Two-column page grid (article + TOC), max-width expands to 1240px         |

---

## Page Components

All in `src/components/docs-shell/page.tsx`. Use these for every docs page.

```tsx
import { DocsPage, DocsTitle, DocsDescription, DocsBody } from "@/components/docs-shell/page";

<DocsPage toc={toc}>
  <DocsTitle>Page Title</DocsTitle>
  <DocsDescription>Optional subtitle.</DocsDescription>
  <DocsBody>{/* MDX content or custom content */}</DocsBody>
</DocsPage>;
```

- `<DocsPage full>` — spans full width (no TOC column), use for wide content like API reference tables
- `<DocsPage toc={toc}>` — renders sticky TOC sidebar at 1180px+ (right column, 230px wide)
- Article max-width is 760px (760px + gap + 230px TOC = ~1060px inside 1240px container)

`DevelopmentNotice` (`src/components/docs-shell/development-notice.tsx`) is the
shared active development banner. The catch-all route places it below the
description on the docs home and every `reference/api` page. Earn pages use the
same component with Earn-specific copy from `src/lib/development-notice.ts`;
`expandDocsBlocks` includes that notice in Markdown and AI output too. Its
marker, fill and border use the `--attention*` tokens.

### Page actions and the Markdown agents get

`[[...slug]]/page.tsx` puts the title in `.launch-docs-header` beside `PageActions` (`page-actions.tsx`): **Copy page**, with View as Markdown and Open in ChatGPT or Claude behind its chevron. Copy page fetches the page's `.md` and copies that response, so it always matches what agents get; below 640px it drops its label. The `.md` route (`src/app/api/docs-md`) opens every page, the home included, with a one-line context block linking the docs index (`/docs.md`, every page), `llms.txt` (the key pages) and `SKILL.md`, then the page's title and description.

Popovers (`fumadocs-ui/components/ui/popover`) render in a portal outside `.sdp-docs-shell`: give their content `.launch-popover`, which sets the type, surface, `--elevation-popover` and the motion-token animation.

A guide's `<Tab>` maps to `DocsTab` in `code-example.tsx`. Inactive panels stay
mounted and hidden so search and heading links can open them. The table of
contents shows only the visible path's headings and updates when tabs change.
Fumadocs reacts to page load and `hashchange`, so the search dialog sets the hash
itself for a result on the page already open (`router.push` fires none).

### Code examples and guide tabs

The shared MDX mappings use `CodeExample`, `DocsCodeBlockTabs`, `DocsTabs` and
`DocsTab` (`src/components/docs-shell/code-example.tsx`). Every code example
has one frame and one header with its language and Copy button. Alternative
languages use a dropdown; a single language uses a static label. Workflow steps
and HTTP response statuses remain tabs. A panel with prose or several blocks
keeps each block's own header. Do not nest another code frame or copy control.

Keep the Shiki `data-language` transformer in `source.config.ts`: the shared
components identify server-rendered code through that metadata and its Shiki
class. Language choices synchronize across matching groups; optional browser
storage must never be required for the controls to work.

`expandDocsBlocks` unwraps `Tabs`, `Tab`, `Callout`, `details` and `summary` into
plain Markdown. Every variant and closed helper remains in Copy page, `.md`
and AI output. `EarnFlow` and `GuideCards` have equivalent Markdown too. Keep
copyable source in MDX; do not depend on evaluated JSX to supply agent content.

Earn guides say "choose a strategy" without recommending a provider. Filter
examples by live availability and required capabilities, never provider name.
Name a provider only to explain its specific behavior or show an API value,
and only while `EARN_SHELF` surfaces it (root `AGENTS.md`).

### CSS classes (for custom elements within pages)

| Class                       | Element                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.launch-docs-title`        | H1, clamp(30px, 3.4vw, 36px), weight 500, letter-spacing -0.02em: the article display size, above the tokens' 24px page title                            |
| `.launch-docs-description`  | Subtitle `<p>`, `--font-size-subheading`, `--ink-secondary`, max-width 720px                                                                             |
| `.launch-docs-body`         | Content wrapper, `--ink-secondary`                                                                                                                       |
| `.launch-mdx-heading`       | Base heading style (weight 500, `--ink`, `--letter-spacing-heading`)                                                                                     |
| `.launch-mdx-heading-2`     | H2: `--font-size-heading` (24/32), margin-top 52px                                                                                                       |
| `.launch-mdx-heading-3`     | H3: `--font-size-subheading` (18/24), margin-top 34px                                                                                                    |
| `.launch-mdx-heading-4`     | H4: `--font-size-field` (16/24), margin-top 28px                                                                                                         |
| `.launch-mdx-paragraph`     | Body paragraph, 15px, line-height 1.68, margin-bottom 18px                                                                                               |
| `.launch-mdx-link`          | Links: `--ink`, weight 500, `--ink-tertiary` underline offset 3px                                                                                        |
| `.launch-mdx-list`          | `<ul>` / `<ol>` one-column grid (`minmax(0, 1fr)`, so a code block in an item scrolls instead of widening the page), gap 9px                             |
| `.launch-mdx-table-frame`   | Wraps every MDX table: border, `--corner-card` radius, `--paper-card` bg; a table wider than the column scrolls inside it                                |
| `.launch-mdx-table`         | Full-width table inside the frame                                                                                                                        |
| `.launch-mdx-th`            | Table header: `--paper-tile` bg, 13px, weight 500                                                                                                        |
| `.launch-mdx-td`            | Table cell: 14px                                                                                                                                         |
| `.launch-docs-action-links` | `<ActionLinks>`: a page's action links as raised chips (`--chip` + `--chip-ring`); a `download` link leads with a download icon, a JSON link with braces |

`DocsBreadcrumb` (`breadcrumb.tsx`) follows the root navigation: the home page and direct sidebar pages have no breadcrumb, and detail pages link back through their section pages. A page whose file folder is not its navigation parent sets `breadcrumbParent` in frontmatter; Create a wallet points to Wallets. Breadcrumbs never show unlinked folder labels.

---

## Sidebar Components

`src/components/docs-shell/sidebar.tsx`: `"use client"`, receives `tree` (the page tree cut to what the sidebar draws, `sidebarTreeOf`, since every page ships it), `sectionOverrides`, optional `dashboardUrl` and `agentSetup`. Search sits above the compact Dashboard link and **Agent setup** menu (`agent-setup.tsx`): one tab per coding agent, each a copyable `npx skills add` command. The layout builds the commands with `getAgentSetupOptions()` (`src/lib/agent-setup.ts`). Nothing unreleased is offered on any deployment: the docs skill always installs, and a module skill in `MODULE_SKILLS` shows only while its `listed` toggle is true, its module is stable, and the deployment publishes that module (`isModulePublished`). The MCP tab's toggle is `DOCS_MCP_COMMAND`: null hides it until the docs MCP ships. The footer holds one environment-status line (its mainnet half links Go to mainnet) and the Fumadocs `ThemeSwitch` (light, dark, system); AI resources link to `llms.txt`. The top-level entry a page sits under stays highlighted like the page: its breadcrumb's first page, which the layout passes for the pages whose path does not say it (`sidebarSectionOverrides`, `src/lib/breadcrumbs.ts`), else the longest top-level URL its path extends (`sectionByPath`, `src/lib/sidebar-section.ts`).

**Do not add new navigation patterns outside the page tree.** Navigation is auto-generated from `source.pageTree` via Fumadocs. To add pages to the sidebar, add MDX files to `content/docs/` and update `meta.json`.

The root `meta.json` pins Get started and Go to mainnet first, then groups direct
links under Learn, Modules and Resources. Keep other detailed guides linked from
their section landing pages and searchable; `generate:ai` includes every
published page in `llms-full.txt` whether or not it appears in the sidebar.
Two entries there are folders. Developing with SDP (`developing-with-sdp`) holds
Core concepts as its own row, the pages its Read next list links, and Reference >
Conventions as a nested folder. API Reference (`reference/api`) opens to the current
family and group inside the reference, each operation with its method. A folder
closes again when the page leaves it, since the layout persists.
`generate:api` writes its `meta.json` without `index`, so the directory page
stays the folder's own row (Fumadocs makes a listed `index` a child instead). The sidebar scrolls the current row into view when it changes.

### Navigation node icons (`navigation-node.tsx`)

Sidebar icons are optional and opt-in per page/folder. Set `icon: <LucideName>` (e.g. `icon: BookOpen`) in a page's MDX frontmatter or a folder's `meta.json`; the loader in `src/lib/source.ts` resolves the name against `lucide-react` exports (unknown names throw at build time) and `NavigationNode` renders it before the label via `.launch-docs-nav-icon`. The one exception is `icon: method:<METHOD>`, which the API reference generator writes on each operation page: it renders the HTTP method in its colour instead of an icon. Pages without an `icon` stay text-only. The folder expand/collapse chevron (one `ChevronRight` that turns to point down while the folder is open, on the motion tokens; the toggle carries `aria-expanded`) is unrelated and always shown.

### Search

`RootProvider` (root `layout.tsx`) supplies the search hotkey and
`DocsSearchDialog` (`search-dialog.tsx`), pointed at `docsSearchApiPath`
(`/docs/api/search`, `src/lib/site.ts`) and the Orama route at
`src/app/docs/api/search/route.ts`. Keep it under `/docs`: the dashboard proxy
does not forward `/api/search` (`site-urls.test.ts` pins this). The route removes
text repeated across 12 or more pages and gives each result its breadcrumb.
`rankTitlesFirst` (`src/lib/search-rank.ts`) prioritizes exact page URLs,
operation names, endpoint labels and titles, then relevant headings and title
or description matches. Guides win ties with API reference pages.

Only admitted `content/docs/` MDX enters search; JSX-rendered content like
`DocsHome` does not. Fumadocs normally omits code fences. For admitted Earn
pages, `remarkDocsBlocks` also indexes code identifiers under their enclosing
headings. Keep the module gate intact; private drafts must not enter the public
index. The sitemap is `/docs/sitemap.xml` (`src/app/docs/sitemap.ts`), and
`robots.txt` names it. The sidebar's trigger is `.launch-docs-sidebar-search`.

---

## Sidebar CSS Classes Reference

| Class                             | Purpose                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `.launch-docs-sidebar`            | Fixed 320px sidebar, `--paper-side` bg, border-right                                                                              |
| `.launch-docs-sidebar-header`     | Logo, action chips and search, border-bottom                                                                                      |
| `.launch-docs-brand`              | Logo link (flex, gap 12px)                                                                                                        |
| `.launch-docs-brand-mark`         | 36×36px icon box, `--paper` bg, border-radius 10px                                                                                |
| `.launch-docs-sidebar-actions`    | Compact Dashboard and Agent setup links below search                                                                              |
| `.launch-docs-sidebar-action`     | Text link to the dashboard                                                                                                        |
| `.launch-docs-sidebar-search`     | Search trigger, `--control-height-md`, `--wash` fill; the `⌘K` keys are chips                                                     |
| `.launch-docs-sidebar-nav`        | Scrollable nav area                                                                                                               |
| `.launch-docs-nav-item`           | Page link: `--font-size-body`, `--ink-secondary`, `--wash` on hover                                                               |
| `.launch-docs-nav-item.is-active` | Active page, or the top-level entry the page sits under: `--wash-strong` bg, `--ink`, weight 500                                  |
| `.launch-docs-nav-folder`         | Folder container                                                                                                                  |
| `.launch-docs-nav-folder-row`     | A folder's row and its one highlight, toggle included: `--wash` on hover, `--wash-strong` (`.is-active`) on the folder's own page |
| `.launch-docs-nav-folder-btn`     | Non-linked folder toggle: same `--ink-secondary` and weight 400 as ordinary links                                                 |
| `.launch-docs-nav-folder-link`    | Linked folder: ordinary link styling; inherits the row's selected-page highlight; click opens or toggles its folder               |
| `.launch-docs-nav-toggle`         | Expand/collapse chevron button, 28px                                                                                              |
| `.launch-docs-nav-children`       | Children container, 14px further in per level, highlights included                                                                |
| `.launch-docs-sidebar-section`    | Section label: `--font-size-meta`, `--ink-tertiary`, sentence case                                                                |
| `.launch-docs-sidebar-separator`  | Plain 1px `--rule-faint` rule                                                                                                     |
| `.launch-docs-sidebar-status`     | Footer: one environment line and the theme switch                                                                                 |

---

## Creating a New Page

1. Add an MDX file to `content/docs/<section>/my-page.mdx`. The catch-all docs
   route serves it; no page component is needed.
2. Link it from the section landing page. Add it to `meta.json` only if it
   belongs in the sidebar.
3. Run `pnpm --filter sdp-docs check:prose` and `check:links`.

## Prose density

Keep page descriptions within 130 characters. Limit paragraphs and table
cells to 80 words.
`check:prose` checks both guides and generated pages after `generate:api`.
Field types, constraints and enum lists don't count as paragraphs.

OpenAPI owns endpoint copy. Keep titles within 70 characters. The first
sentence becomes the page description, so put links in later sentences.
State the outcome first, then the next decision or a link to the guide.
The API spec test limits each operation description to one paragraph of 240
characters, including Markdown. Put input rules on fields and error codes
and recovery steps under the matching response. Keep who signs, when money
moves and when a retry is safe explicit.

## Unpublishing a Page

Every MDX under `content/docs/` is built, served, indexed for search, and
included in `llms-full.txt` when its release channel publishes it. Removing a
nav entry only hides the sidebar link. To take a page down while keeping it in
the repo:
1. `git mv` it under `content/unpublished/` (same relative path). Production
   builds and public generators do not read that directory.
2. Remove it from the section `meta.json`.
3. Repoint or drop inbound links from other pages; `check:links` fails on a link to a missing page.
4. Run `pnpm generate:api && pnpm generate:ai` and commit `public/llms*.txt`; CI diffs them against the generated output.

## Release Channels

Each docs deployment documents only what its release channel publishes. The API decides that (`createPublicSurfaceManifest` in `apps/sdp-api/src/openapi/spec.ts`: modules, ramp and custody providers and the actions an API key can be granted, plus the rate limits every channel enforces); `generate:api` writes it to `src/generated/public-surface.json` from `SDP_RELEASE_CHANNEL` (required on Vercel; `experimental` when unset elsewhere, which is what the committed file holds).

Before documenting a new ramp provider, follow
`docs/contributing/ramp-provider-safety.md` and verify its sandbox settlement
evidence. Describe provider `settled` as pending chain verification, not final
delivery.

Gates follow module declarations, never sentences:
- A page about one module takes `module: issuance` (or `ramps`, …) frontmatter; a page about one ramp provider takes `rampProvider: moonpay` (ramp provider pages are `payments/ramps-<provider>.mdx`). Outside the channel the page leaves `source` (it 404s and drops out of the sidebar, search, sitemap and the Markdown route) and the `llms*.txt` files.
- A custody-provider guide takes `custodyProvider: <provider>` frontmatter,
  or `byokCustodyProvider: fireblocks` when it covers only BYOK setup (a
  channel running only the provider's Managed custody leaves it out).
  Link it from shared pages with `<CustodyProviderGuides />`; the page and
  links follow the provider's publication in the API manifest.
- Shared pages never name a module. Module-specific content lives on that module's pages; where a shared page lists modules, providers, tutorials or operations, it places a generated block instead: `<ModuleTable />`, `<ModuleCapabilities />`, `<RampProviderMatrix />`, `<CustodyProviderTable />`, `<TutorialLinks />`, `<ApiKeyGrantsTable />`, `<RateLimitTable />` for general limits, and `<MeteredQuotaTable />` for Earn quotas where published. The blocks render from `src/lib/docs-catalog.ts` (add a module or provider there) and the manifest.
- `remarkDocsBlocks` (`src/lib/docs-blocks.ts`) expands the blocks before Fumadocs extracts headings and search text; `expandDocsBlocks` puts the same Markdown into raw MDX for the llms files, the Markdown route and the link checker. A `rotate-providers` code fence shows only published providers.
- A guide request that matches the public operation's example uses
  `<ApiExample operation="create-wallet" />` (or `language="ts"` / `"py"`).
  `generate:api` writes `src/generated/api-examples.json` from the channel's
  public reference and shared snippet model. An optional query parameter enters
  the sample when the OpenAPI parameter itself has an example. The Earn
  positions sample uses `ownerAddress` to read one wallet's positions.
  Keep a hand-written call only when it teaches a different body, query, retry
  key or multi-step flow.
- Frontmatter (titles, descriptions) of shared pages must stay module-neutral.
- `check:links` checks the channel in the manifest; CI runs it on `experimental`, `beta` and `stable`.
- `check:links` resolves this repository's `tree/main` and `blob/main` GitHub links against the checkout instead of fetching them, so a page can link a file its own PR adds, and a wrong path fails offline.
- `src/components/docs-shell/home.tsx` lists custody, ramp and RPC partners from the shared provider registries. Custody and ramp logos follow their release-channel gates. Add a logo mapping when a provider is added.
- Committed generated files (`public/llms*.txt`, Postman, `reference/api/index.mdx`, `src/generated/public-surface.json`, `src/generated/api-examples.json`) are built at `experimental`; the deployment's build regenerates them for its channel. The root `content/docs/meta.json` is hand-maintained.
- The docs skill (`public/SKILL.md`, and the same file at the repo's `skills/sdp-docs/SKILL.md`, which `npx skills add` installs from GitHub) is the exception: it names no module, so one copy fits every channel. `generate:ai` links only shared pages from it and fails on a gated or missing one; send readers to `llms.txt` for what a channel publishes. The committed copies name production; each deployment serves `/SKILL.md` with its own URLs, and the skill tells agents to read the files of the deployment they work on.

API reference pages are different: they are generated from the public OpenAPI document, a folder per tag, so a family appears and disappears with its release channel. The docs keep no list of families of their own, and an untagged operation fails `generate:api`.
`generate:ai` reads that channel's generated `apps/sdp-api/generated/openapi.json`
after `generate:api`. `@sdp/api-catalog/ai-discovery` renders both the docs
`llms.txt` and API `/llms.txt`, so their public endpoint family lists come from
the same channel-filtered tags. Change that shared
generator when changing family discovery, not either output alone.
The generated API Reference index is a directory of published families: one
link and description per family in `<ApiFamilyList>`. Shared API conventions
and Postman resources stay on this parent page. Each family's own page holds
its only operation table, with links to the dedicated operation pages. The
generator checks directory coverage and each family's operation coverage.
The canonical stable API's `/docs` redirects to the directory; other API hosts
keep Swagger UI for their own release channel.
- `openapi:generate` also writes the channel's reference model (`apps/sdp-api/generated/api-reference.json`, gitignored; the contract is `@sdp/api-catalog/reference`, built by `apps/sdp-api/src/openapi/reference.ts`). A schema keyword the model cannot carry fails the build there, and so does a `oneOf` or `anyOf` variant it cannot title (no property each variant pins to its own value, no description, no type): give that variant a `description` in its zod schema.
- `@sdp/api-catalog/catalog` lists every operation in that reference,
  including Health and Projects. `playground:generate` projects the existing
  dashboard playground sections from it into
  `packages/sdp-api-catalog/src/generated/playground-catalog.json`. The
  `modules` projection is the dashboard proxy's allowlist. The `earnEmbed`
  projection shares three request examples with the Embedded Yield guide.
  `channelOverrides` covers forms whose fields or examples
  differ from experimental, derived from each channel's public document.
  Generated forms use that projection; curated transfer status options follow
  the offered ramp providers. Do not prune a status globally: payment requests
  independently own names such as `awaiting_payment` and `canceled`.
  Shared OpenAPI properties declare `MODULE_GATE` when a module owns the whole
  field; `pruneUnpublishedValues` removes it and its required entry on excluded
  channels. `TRANSFER_STATUS_GATE` scopes transfer status filtering to that
  schema. `CUSTODY_MODE_GATE` narrows a field to the custody providers its
  channel offers in that mode, and `CUSTODY_PROVIDER_GATE` drops a provider's
  own fields (Fireblocks transfer tracking) where it is not published.
  `DESCRIPTION_GATE` supplies alternate shared prose when its module is
  excluded, preserving the full description for experimental and internal
  documents. Keep ownership on the source schema, not in the docs generator.
  It also drives `Run in dashboard` on operation pages
  (`src/lib/playground-link.ts`): only catalogued method/path pairs get a link.
  The link carries the generated endpoint ID through sign-in and project
  selection and opens a new tab; the dashboard resolves it to a curated form
  when their IDs differ.
  `vercel.json` pairs the docs project with `sdp-web`; `dashboard-url.ts` uses
  `VERCEL_RELATED_PROJECTS` and `VERCEL_ENV` to link to the same branch's web
  preview. A preview without pairing hides the action. Production falls back to
  the canonical platform origin, and local development uses `localhost:3000`.
  Malformed configured URLs fail the build. `remarkDashboardLinks`
  (`src/lib/dashboard-links.ts`) points a page's account links (`https://platform.solana.com`,
  `/sign-up`, `/sign-in`) at the same paired dashboard, so the beta docs send new readers to beta;
  a link text naming the production host names the paired one. Dashboard pages (`/dashboard`, Go to
  mainnet's link) and `/docs` stay canonical: mainnet is requested on production. Pages keep writing
  the canonical URL.
- `generate-api-docs.mjs` parses it and, with `scripts/lib/api-reference-page.ts`, writes a folder per family (`reference/api/<family>/`): `index.mdx`, the family's table of operations (Method, Endpoint, Summary, each row one link to its operation), and a page per operation named by its `endpointId` (`create-wallet.mdx`), which the folder's `meta.json` lists in document order. An operation page is titled by its summary, described by the description's first sentence, and holds its parameters, request body, responses, cURL, TypeScript and Python samples, success examples and one route-specific error example when available. The shared Idempotency-Key contract is summarized with a link to its guide; OpenAPI retains the full contract. Under Responses, each JSON body's fields nest under its status; a status whose fields an earlier status already lists says "Same fields as `400`." The generator fails if a table misses an operation or a page misses a sample.
- A family whose routes name groups (`x-sdp-group`, the model's `group`; two or more) keeps each group's pages in a `(group)` folder with its own `meta.json`: Fumadocs shows it as a collapsible sidebar folder and leaves it out of URLs, so an operation stays at `<family>/<endpointId>`. Its table gets a heading per group. `operationGroups` lays out both; a family with fewer than two groups stays flat. Scripts that read files take slugs from `docsPageSlugOf` (`src/lib/site.ts`), which drops `(group)` folders as Fumadocs does, and the `.md` route reads the page's own file (`page.path`).
- Reference content is Markdown, so `.md`, `llms-full.txt` and search carry
  its text. `expandDocsBlocks` writes `<ApiEndpoint />` as `METHOD /path` in
  a code span (search gets the same text); the dashboard action appears only
  in the browser. It unwraps the wrappers to their content:
  `<ApiFamilyList>` points each entry at its family's `.md`, and
  `<ApiOperationTable>` points each row at its operation's `.md`, while
  `<ActionLinks>` (a page's action links as chips, the Postman download),
  `<ApiOperation>` and `<ApiPanel>` only lay a page out. A new reference
  component needs both forms. `check:links` accepts a page's `.md`, and
  `generate-ai-resources.ts` reads a family folder's index as its first page
  and names a group's section after its family (`Payments: Transfers`).
- On a reference page, `remarkDocsBlocks` sets each `·` between a field's facts in a `.launch-api-separator` span so the dots get room, and turns a family table's method cells into `.launch-api-method` badges (the Markdown keeps the code span). On an operation page it first runs `layoutOperationFields` (`src/lib/api-reference-fields.ts`): a field's first line drops the dots between its name, type and required, giving each a span; each status becomes a tab of `<ApiResponses>`, whose tabs wrap to a second row rather than run off a narrow column and stick from 768px; and a field's own fields or variants fold behind `<ApiFold>`, a native `<details>` that starts closed (the guides' `details` rules skip `.launch-api-fold`, which styles its own spacing and label). A field line it cannot read, or a status listed twice, fails the build; a description's own bullet list stays prose. A "Same fields as `400`" status gets a copy of those fields without source positions, so search indexes them once. Both components exist only on the page, so they need no Markdown form; the generator and the pass share their markers through `src/lib/api-reference-format.ts`. On every page, guides included, it points code blocks at this deployment's API: it swaps `canonicalSite.apiUrl` for `apiUrl` (`src/lib/site.ts`, from `NEXT_PUBLIC_SDP_API_URL`, which the Docker image fills in at start). On Vercel the variable needs setting per environment, like `SDP_RELEASE_CHANNEL`; a deployment without it shows the canonical host. The MDX and the committed llms files keep the canonical host; what agents read is rewritten when served (below).
- Agent-facing files are served with the deployment's own URLs: `toThisDeployment` (`src/lib/site.ts`, over `toDeploymentUrls` in `@sdp/types/site`) rewrites production's docs, discovery-file and API URLs in `llms.txt`, `llms-full.txt`, every `.md` page and `/SKILL.md` (a `beforeFiles` rewrite to `/docs/api/skill`), so an agent that starts on the devnet sandbox stays on what it publishes. Dashboard pages, and a URL in inline code (where a page names one environment's host, as the environments table and Go to mainnet do), stay canonical; write a "this deployment" URL as a link, bare text or a code block. Pages link API URLs (an OpenAPI link) through the same rewrite. The API lists `PUBLIC_API_ORIGIN` as its OpenAPI server and rewrites its own `/llms.txt` the same way.
- On an operation page, `apiReference: true` makes the page full width with no table of contents and scopes the `.is-api-reference` styles in `globals.css`, and `icon: method:<METHOD>` puts its method beside it in the sidebar (`src/lib/source.ts`). Each sample is a box whose code scrolls inside it. From 1280px its `<ApiPanel>` (the samples and example responses) sits beside the body, and the page grows to 1560px with the panel up to 640px; on a window at least 640px tall it stays in view, sized to the window, and never scrolls itself: the last box (the example responses) takes the height left, about 9 lines at 640px. Below, it follows the body.

Reference > Conventions (`content/docs/reference/conventions/`) holds the rules every route shares (errors, pagination, rate limits, versioning) and links the authentication, environments and idempotency guides; the API Reference index links it, and the sidebar lists it under Developing with SDP (its breadcrumb parent). Write these pages by hand without naming modules. The rate limits page generates general limits with `<RateLimitTable />` and Earn quotas with `<MeteredQuotaTable />` on channels that publish Earn. Keep the pages outside `reference/api/`, which `generate:api` rewrites.

`scripts/lib/ai-resource-pages.ts` orders admitted pages by navigation, resolves
metadata paths relative to their folder, and includes unlisted pages once.
Metadata never admits a gated page. Keep optional Earn discovery links behind
the same filtered page map.

### Earn docs

Earn uses the same `module: earn` frontmatter and release-channel rules as
every other module, with no separate publication flag or preview override. Its
guides live in `content/docs/earn`, with Embedded Yield in
`content/docs/guides/embedded-yield.mdx`. The public contract has five core
routes and five shared operation routes; the API reference nests the operation
routes under Earn as their own Operations group (`EARN_GROUPS.operations`), and
the six WisdomTree onboarding operations stay internal. OpenAPI owns request
and response contracts, and the guides own the walkthrough. Do not maintain a
second hidden core contract.

Lead with `source.ownerAddress`. The wallet might be the developer's or one
connected to an app. Describe the signer by role. For `source.walletId`,
submit without signed bytes and follow any provider approval steps. Keep
the quickstart focused on external signing and link to integration details
for custody deadlines, fees and cancellation. The next actions table covers
every `nextAction.type` the operation schema allows. Assume readers know
Solana signing and wallets. Link to Solana's docs for setup and signing
instead, and to `examples/earn-quickstart/wallet.ts`, which the quickstart's
TypeScript imports. Code examples are TypeScript first, with curl as the second
tab. `earn-guide-examples.test.ts` parses each titled request block
(`deposit.json`, `submission.json`, `withdrawal.json`) with the API's own
schemas and runs the quickstart's TypeScript steps as one script, so a step may
use only names an earlier step defines.

## Do's and Don'ts

- **Do** read colors, type sizes, radii, control heights and motion from `@sdp/design-tokens` (`--paper*`, `--ink*`, `--rule*`, `--wash*`, `--font-size-*`, `--corner-*`, `--control-height-*`, `--motion-*`)
- **Do** use `var(--font-sans)` for text and `var(--font-mono)` for code, at weights 400 and 500 only
- **Do** use `<DocsPage>`, `<DocsTitle>`, `<DocsDescription>`, `<DocsBody>` as the page wrapper
- **Do** use Lucide React for all icons (already a dependency)
- **Don't** hardcode colors — always use design tokens
- **Don't** add new global layout structures — the shell is `sdp-docs-shell` → sidebar + main, keep it
- **Don't** use Fumadocs UI components directly for layout (they're used internally); the custom shell wraps them
- **Don't** change `--color-fd-*` tokens independently: they point at the palette
- **Don't** drop the `*` border rule in the base layer of `globals.css`: Tailwind's preflight resets every border to `currentColor` after Fumadocs' base layer sets it


When working on design or frontend changes:
- Reuse existing templates and typography styles from the codebase rather than creating new ones when something suitable already exists.
- When adding images, download and store a local copy in the project. Never reference external URLs directly.
- Raw `<img>` srcs (JSX/TSX or inline `<img>` in MDX) must point at `/docs/images/...`, not `/images/...`. Production traffic arrives through sdp-web's `/docs/:path*` proxy, which never forwards root-level `/images` requests; a rewrite in `next.config.mjs` maps `/docs/images/*` back onto `public/images/*`. Markdown-syntax images (`![](/images/...)`) are exempt: fumadocs-mdx compiles them to static imports that already resolve correctly.
- sdp-web forwards only `/docs`, `/docs/*`, `/docs.md`, `/llms.txt`, `/llms-full.txt`, `/SKILL.md`, `/postman/collection.json` and `/provider-onboarding/*` to this app (`docsProxyPath` in `apps/sdp-web/src/lib/docs-proxy.ts`, without the visitor's cookies). Any other root-level route here 404s on platform.solana.com until it is added there.
- Use proper image sizes relative to their container — do not use oversized images (e.g., 1024px for a 32px container). Use at most 2x the container size for retina support.
- A Markdown image fills the column, so a 2x screenshot of something narrower (a dialog, a menu) shows larger than life. Use a raw `<img>` with `width` and `height` at half its pixel size and `height: "auto"`, as the API key dialog in `manage-api-keys.mdx` does. Outside a list, also give it `margin: "0 0 18px"`: no paragraph wraps it, so without the margin the next block sits flush against it.
- Run `npm run build` and check for errors before pushing to staging.

# Solana Developer Platform

This file is the canonical agent guide for this repository.

PR screenshots belong directly in the PR body as GitHub attachments. Never
commit PR screenshots or create a repository folder for them.

## Repo layout

- `apps/sdp-api`: Node.js API deployed to Cloud Run, OpenAPI source, route handlers, Postgres/Redis integrations
- `apps/sdp-web`: dashboard application
- `apps/sdp-docs`: public documentation site and generated API reference
- `packages/sdp-types`: shared runtime types and shared product constants
- `packages/sdp-design-tokens`: shared design tokens (CSS custom properties, Tailwind theme mapping); see its README
- `packages/sdp-ui`: the dashboard's UI primitives (`@sdp/ui`) over `@solana/design-system` and the design tokens; `apps/sdp-web/src/components/ui/*` re-exports them; see its README
- `packages/sdp-api-catalog`: what the API, the dashboard and the docs share about the public API (`@sdp/api-catalog`): the API reference model and the request snippets; see its README

## Source of truth

- Public API contract: `apps/sdp-api/src/openapi/**`
- Public docs navigation: `apps/sdp-docs/content/docs/meta.json`
- Generated API docs: `apps/sdp-docs/content/docs/reference/api/**`
- AI discovery resources: `apps/sdp-docs/public/llms.txt`, `apps/sdp-docs/public/llms-full.txt` and the docs skill `apps/sdp-docs/public/SKILL.md` (served at `/SKILL.md`; the same file is `skills/sdp-docs/SKILL.md`)

## Generated files

Do not hand-edit generated artifacts. Regenerate them with the owning script.
- OpenAPI JSON: `pnpm -C apps/sdp-api openapi:generate`
- Route actions inventory (`apps/sdp-api/src/openapi/route-actions.generated.json`): `pnpm -C apps/sdp-api route-actions:generate`
- API playground catalog: `pnpm generate:api-playground`
- API reference docs: `pnpm -C apps/sdp-docs generate:api`
- AI discovery resources and the docs skill (both `SKILL.md` copies): `pnpm -C apps/sdp-docs generate:ai`

## Public vs internal surfaces

Public docs and AI artifacts should mirror the supported public surface only.
- Public API families are the ones the deployment's release channel runs (`SDP_RELEASE_CHANNEL`; prod and stage run `stable`, dev `experimental`), so no deployment documents a route it refuses with 403. Every surface derives from the module maturity in `packages/sdp-types/src/release-channels.ts` and the route inventory in `apps/sdp-api/src/routes/route-modules.ts`; never hand-maintain another list or move content to hide a module.
  - Public OpenAPI: `createPublicOpenApiDocument({ releaseChannel })` in `apps/sdp-api/src/openapi/spec.ts` drops other modules' routes, and `openapi/release-channel-values.ts` drops their enum values, examples and `oneOf` branches from shared schemas (classify a new wallet-binding permission there and a new wallet purpose in `WALLET_PURPOSE_OWNERS` in `packages/sdp-types/src/release-channels.ts`, which the dashboard's purpose pickers filter by too; an action's owner comes from the registry in `packages/sdp-types/src/actions.ts`). A custody provider is named where `isCustodyProviderPublished` in `packages/sdp-types/src/release-channels.ts` allows it: the channel offers it in some custody mode, and never `local`, which runs only self-hosted. A field about one custody mode declares `CUSTODY_MODE_GATE`, and a provider's own fields `CUSTODY_PROVIDER_GATE`. The API serves `/openapi.json` and `/llms.txt` for its own channel at runtime.
  - Docs site, API reference, Postman and `llms*.txt`: the docs build reads `SDP_RELEASE_CHANNEL` (required on Vercel, set per environment like sdp-web; the Dockerfile build arg defaults to `experimental`). The API writes what the channel publishes (modules and ramp providers) to a manifest the docs build reads. Gates follow module declarations: a page about one module takes `module: <module>` frontmatter (or `rampProvider: <provider>`), shared pages never name a module, and lists of modules, providers or operations are generated blocks (see `apps/sdp-docs/CLAUDE.md`, "Release Channels"). Committed generated artifacts are built at `experimental` (an unset channel), so CI drift checks see every module; CI also checks links on `beta` and `stable`.
  - API playground: the committed catalog holds every channel's operations with their module; the dashboard filters it, and the hand-authored forms, by its own channel.
- A `stable` deployment serves `beta` modules as a private preview: only to organizations whose Clerk `private_metadata.sdp.previewModules` lists them, and never on a public surface. Every gate goes through `isModuleOpenToOrganization` (`packages/sdp-types/src/release-channels.ts`); see ADR 0005, "private preview", before touching one.
- **Docs name only surfaced Earn strategies.** A guide, API description, example or AI resource names an Earn provider or strategy only while `EARN_SHELF` (`packages/sdp-types/src/earn-shelf.ts`) lists it on some cluster. One off the shelf is never named, even while its exits still run; describe its route by id (`provider_order`, `operator_redemption`) instead.
- Earn follows the same release-channel publication rules as every module. Its guides live in `apps/sdp-docs/content/docs/earn`, carry `module: earn`, and publish wherever Earn's maturity allows. The public OpenAPI contract includes only the pinned partner operations; WisdomTree onboarding remains internal.
- Hidden/internal families stay out of public AI resources unless product policy changes: `admin`, `onboarding`, `auth`, `organizations`, `members`, `api-keys`
- Every Earn route requires an authenticated credential (an API key, or a dashboard session with a project) and runs in that project's environment. Keep the router aligned with the internal OpenAPI document. The Embedded Yield guide at `apps/sdp-docs/content/docs/guides/embedded-yield.mdx` documents only the pinned public contract and follows the same `module: earn` gate.
- Promoting a route into the public OpenAPI document is a security-relevant scope change, not a docs edit: the PR needs a named security sign-off. For `earn` the pinned list in `apps/sdp-api/src/openapi/spec.test.ts` enforces this (see `apps/sdp-api/src/routes/earn/CLAUDE.md`, "Public OpenAPI promotion").

## Preferred checks

- Docs integrity: `pnpm --filter sdp-docs check:links`
- Docs build: `pnpm --filter sdp-docs build`
- Module boundaries: `pnpm check:module-boundaries`
- API playground drift: `pnpm check:api-playground`
- API typecheck: `pnpm --filter @sdp/api typecheck`
- API tests: `pnpm --filter @sdp/api test`
- Full workspace typecheck: `pnpm typecheck`

## Implementation guidance

- **Earn provider maintenance has one guide:**
  [packages/sdp-earn/src/providers/AGENTS.md](packages/sdp-earn/src/providers/AGENTS.md).
  Read it before adding a provider or changing offerings. It owns registration,
  hide/restore procedures, propagation timing and verification. Link to it;
  do not copy its checklist into other guides.

- **Every route declares one action.** `requireAction("module.verb")` (`apps/sdp-api/src/middleware/require-action.ts`) from the registry in `packages/sdp-types/src/actions.ts`, or `publicRoute(reason)`; `route-actions.test.ts` fails a route that declares neither. API keys hold explicit grants (no role, no wildcard) and can never hold key, member, organization or project administration or any `configure`.
- **A route in a grouped API family names its docs group.** Payments, Issuance, Counterparties and Earn (operations included) routes set `[DOCS_GROUP]: <FAMILY>_GROUPS.<group>` beside their `tags` (`apps/sdp-api/src/openapi/paths/helpers.ts`); the API reference shows each group as a folder of its family. `openapi:generate` fails a family that names groups on some routes but not all.
- **An API change ships with its docs (hard rule).** Any change a caller can see (a route, a
  request or response field, an enum value, an error code, an HTTP status, a header, or behavior)
  updates the docs in the same PR: its OpenAPI description in `apps/sdp-api/src/openapi/**`, the
  artifacts under "Generated files" regenerated at an unset channel (CI diffs them), every
  hand-written page under `apps/sdp-docs/content` (`content/unpublished` included) that shows the
  request, the response or the behavior, and the dashboard playground's hand-authored forms
  (`apps/sdp-web/src/app/(session)/dashboard/[projectId]/**/*-playground-config.ts`). Run
  `pnpm --filter sdp-docs check:prose` and `check:links`, and name the changed docs in the PR body;
  an API PR with no docs change says why.

- Follow `docs/contributing/code-standards.md` (correctness, concurrency, TypeScript, API, and dashboard rules). Reviews enforce it.
- Use `timestamptz` for new PostgreSQL instants, UTC with milliseconds on the API,
  and the viewer's locale and time zone for display. Follow the shared
  [timestamp rules](docs/contributing/code-standards.md#timestamps) for cache
  units, existing text columns, and rolling migrations.
- Every new ramp provider and ramp settlement change follows
  `docs/contributing/ramp-provider-safety.md` before review or release.
  `docs/testing/ramps-sandbox.md` shows how to run one end to end against the
  provider sandboxes locally.
- Prefer reusing generated docs/OpenAPI metadata instead of duplicating route inventories by hand.
- Keep public URLs coherent with the shared site constants in `@sdp/types/site`.
- When changing docs URLs or discovery resources, update both the docs site and any product links that point at it.
- Update `docs/architecture/module-map.md` with `pnpm generate:module-map`; do not edit it by hand.
- A new env key the API reads goes in `apps/sdp-api/src/types/env.d.ts`, `scripts/secret-keys.mjs` and
  `turbo.json` `globalEnv`: turbo drops undeclared keys, so without the last two the local API never sees it.
- The self-hosting configurator (`packages/sdp-env-config/src/fields.ts`) writes only keys something reads.
  `scripts/check-env-configurator-drift.mjs` also passes any key `infra/self-hosted/.env.example` or
  `API_LOCAL_ENV_KEYS` lists, and neither proves a reader, so find the reader before adding a field; a choice
  that only shapes the form goes in `UI_ONLY_KEYS` and that script's `IGNORE`.
- The root `docker-compose.yml` passes each `sdp-api` and `sdp-web` key by hand, so a key the root `.env.example`
  lists needs its passthrough there. `${KEY:-}` sends an empty string: use it only for a key whose reader treats
  empty as unset.
- **Migrations run while the previous revision still serves traffic.** `pnpm check:migration-compat`
  rejects one the previous image cannot run against and common DDL that holds a blocking lock on an
  existing table: build an index `CONCURRENTLY`, alone in a `-- sdp:migration-mode: non-transactional`
  file, and add a foreign key `NOT VALID`, validated in a later migration. Rules and what it misses:
  `docs/ops/release-operations.md`, "Schema compatibility".
- Consume Solana Earn packages only through exact registry-backed versions or the exact-version pnpm
  catalog. Do not commit cross-repository workspace, link, file, Git, or URL dependencies; see
  `docs/architecture/solana-earn-consumption.md`.
- **Earn's shelf is one list.** `EARN_SHELF` in `packages/sdp-types/src/earn-shelf.ts` names every
  strategy, per cluster and provider, that discovery lists and new deposits may open into, and
  `GET /v1/integrations` lists only its providers; the API reads nothing else, and the dashboard
  follows discovery's answer. Surface one: add its `providerReference` with a one-line reason. Hide
  one: delete its line. Offer a provider: give it entries once its catalogue indexes them. Exits never
  read it. The file header has the rules; `apps/sdp-api/src/routes/earn/earn-shelf.test.ts` pins each
  entry to its provider's deployment table.
- **Earn withdrawals have one route table and one rule (ADR 0013).** `EARN_WITHDRAWAL_ROUTES` in
  `packages/sdp-types/src/earn-withdrawal-routes.ts` declares every route; `selectStrategyWithdrawal`
  (`apps/sdp-api/src/services/earn/strategy-queued-operations.service.ts`) prepares the first open
  exit, instant before delayed, and lists the rest in `terms.options`. Callers name another with
  `route` or refresh `optionId`; a recovery is never picked for them. New routes follow the provider
  guide's "Add a withdrawal route".
- **Prod never rolls back on its own after a promotion.** A rollout that fails before its canary is
  restored; three failed canary runs leave the new revision serving. Either way prod is held
  (`sdp_prod_hold`), as after a manual dispatch, until a dispatch with `clear_hold` passes its canary,
  and going back is the one-click `rollback-sdp-api-gcp-prod.yml`. A `breaking` migration deploys
  only while prod serves the commit before its last pending edit (`commit` on `/health/ready`) and is
  never restored. Runbook: `docs/ops/release-operations.md`, "Production Rollback".
- **Idempotency-Key goes through one step, after authorize (hard rule).** Mutating routes of
  `stable` modules run `validate → authorize(fn) → idempotent()`; money routes use
  `key: "required"` at any stage. `authorize` checks access to every resource the request names
  and never state, so a replay passes the same checks as a new request. Wallet bindings come from
  authentication (`getAuth(c)`, read fresh per request); `authorize` never re-reads them. No per-module key handling,
  never on a route whose response carries a secret, and the domain row stays the recovery point.
  See `docs/decisions/0009-idempotency-keys.md`.
- **Money moves only through the signing waists (ADR 0007).** Get a custody signer from
  `createOrgSignerForCustodyWallet` and a sponsor from `createSponsorshipFeePayment` (or its
  wrappers), passing the movement from `MOVEMENTS` in `@sdp/types`; never build a signing adapter
  or fee payer yourself (`pnpm check:value-movement` enforces it). Marking a movement `exit` is a
  security-reviewed change.
- **RPC is a budget (hard rule).** Every provider read, quote and build makes the fewest RPC calls
  that still read every value-bearing input live: no per-call client construction or re-validation,
  no account fetched twice in one operation, static facts cached with a TTL that never stores a
  failure, independent accounts batched, identical concurrent reads shared, no unfiltered
  `getProgramAccounts`, no round trip whose answer is unused. A change to one of those paths states
  its before/after request count. Full checklist: `packages/sdp-earn/CLAUDE.md`, "RPC budget".

## Repo-local skills

- `skills/sdp-docs/SKILL.md`: generated, consumer-facing, read-only docs skill: where the public docs live and SDP's grounding rules (environments, API key grants, Idempotency-Key, prepare vs execute). `generate:ai` writes it with `apps/sdp-docs/public/SKILL.md`; it names no module, so one copy fits every release channel. The docs sidebar's Agent setup menu installs it with `npx skills add`.
- `skills/sdp-tokenization/SKILL.md`: consumer-facing skill for explaining how to tokenize assets with SDP using the supported public docs and API surface. Unlisted in the docs' Agent setup menu (`MODULE_SKILLS` in `apps/sdp-docs/src/lib/agent-setup.ts`) until Issuance ships and its references move off repo paths.
- `.agents/skills/sdp-ui-designer/SKILL.md`: SDP UI design skill for designing, prototyping, reviewing, or implementing payments, wallets, counterparty, and issuance UI. Its bundle ships the canonical token reference (`sdp-design-system.css`) and the UI handoff rules (`AGENTS.md`) alongside the skill; treat those as the design source of truth for UI work.
- `.agents/skills/integrate-ramp-provider/SKILL.md`: explicit-only Payments/Ramps integration router; its sibling skills cover provider registration, rail discovery, estimates, counterparty requirements, on-ramp, off-ramp, and webhooks.
- `.agents/skills/sdp-concise/SKILL.md`: explicit-only, action-first output contract shared by SDP workflows.
- `.agents/skills/sdp-make-pr/SKILL.md`: explicit-only PR creation workflow with technical before/after behavior, flows or pseudocode, verification, and risk notes.
- `.agents/skills/sdp-review/SKILL.md`: explicit-only SDP change-set digest and focused review workflow.
- `.agents/skills/sdp-bug-report/SKILL.md`: explicit-only SDP bug-bash reporting workflow for Linear issue `PRO-1482`.
- `.agents/skills/sdp-module-alignment/SKILL.md`: internal engineering checklist and scanner (`scripts/scan-module.sh`) for bringing a module onto the current architecture and the 2026 design before it is promoted or released, built from Earn's October 2026 alignment.

When updating repo-local skills:
- keep them grounded in the public docs and API reference instead of internal handlers
- prefer concise `SKILL.md` files with deeper material moved into `references/`
- expose new skills from this file so they remain discoverable through the repo's AI entry point

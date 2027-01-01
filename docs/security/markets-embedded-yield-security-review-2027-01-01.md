# Markets Embedded Yield security review — 2027-01-01

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Markets module's Embedded Yield page (`markets/earn` — the Customers tab's
external-wallet holdings view and drill-down, the Embed integration guide, and the
strategy-record deposit/withdraw seams behind them) plus every server it reaches,
reviewed for loss-of-funds and data-exfiltration risks. Baseline `main` at
`d947d8670`. Method: full read of the page's dependency closure — page components,
the data seam (`earn-data.ts`, `earn-customers-data.ts`, `use-earn-movement-reads.ts`,
`earn-client.ts`, `earn-dashboard-client.ts`, `dashboard-fetch.ts`), the BFF proxies
under `app/api/dashboard/markets/earn/` and `app/api/dashboard/operations/`, the API
routes under `apps/sdp-api/src/routes/earn/` with their middleware chain and
repositories, the copyable integration snippets (`@sdp/api-catalog/snippets.ts`), and
the partner example (`examples/embedded-yield-bank/`) — plus sink sweeps
(`dangerouslySetInnerHTML`, `eval`, `innerHTML`, `window.open`, `postMessage`, Web
Storage, clipboard, external `fetch`, secret logging, `_blank` without `rel`) over the
markets subtree. Third delta audit since `bb1651870` (2026-11-11) and `5359a892f`
(2026-12-24).

## Result

No medium-or-higher finding. No code change ships with this record; it documents what
was verified and why the two low-severity notes below need none.

## Verified invariants

| Surface                            | Verified                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication and project scoping | Every Earn route runs `unifiedAuthMiddleware → requireModuleForOrganization("earn") → projectContextMiddleware`; the tenant triple (organization, project, environment) is derived from the membership-checked project row, never a header, and pinned by a conflict-throwing `runInClusterScope`. Every read, including the new customer-totals aggregates, binds all three; organization isolation is additionally FORCE-RLS enforced. A sandbox project cannot read a mainnet project's positions or vice versa. |
| BFF proxies                        | `proxyToSdpApi` refuses unauthenticated calls (401/403), requires `x-project-id`, never copies an inbound header bag, forwards an opt-in `Idempotency-Key` only, and answers `Cache-Control: private, no-store` with `Vary: x-project-id`. `proxyEarnCore` allowlists query keys (unknown or repeated → 400) and strips hidden quote fields for open tabs; every path parameter is `encodeURIComponent`d.                                                                                                           |
| Per-customer data (EARN-028)       | The Customers summary reads end-customer wallet addresses only for the caller's own project (`includeOwnerAddresses` opt-in), through a dashboard client scoped to the session/org/project; `customer-totals` and `customer-reference` refuse API keys (`requireHumanSession` / `authType === "clerk"`), the reference PUT requires the address to already be a customer of the same tenant, and the reference string is `[A-Za-z0-9_-]{1,128}` — no injection into any downstream rendering.                       |
| Cross-project cache isolation      | The dashboard `<SWRConfig>` rebuilds its cache Map per `sessionId:org:userId:projectId` scope (`dashboard-workspace-context.tsx`), so the project-unscoped `dashboard-earn-wallet-position-summary` key can never answer another project; idempotency-key stores scope their entries the same way (`setIdempotencyKeyScope`).                                                                                                                                                                                       |
| Response boundaries and money math | Every dashboard seam parses its envelope with a zod schema (`earn-response-schemas.ts`, `@sdp/types/earn-core`, shared operation schemas); money is a decimal string end to end (`sumDecimalStrings`, `compareUnsignedDecimals` with fail-soft semantics — unparseable never means zero, it means unavailable/withheld).                                                                                                                                                                                            |
| Funds movement                     | Deposit/withdraw prepare under durable retry keys claimed before send, with wire-exact fingerprints (a Max and its typed shares are one request; a tolerance re-encoding is the same request); `submit` keys survive until a readable answer retires them, and an outlived or unpersisted key refuses to send (409/428) rather than risk a double movement. The API re-checks authorization, quota, eligibility and signature before broadcast; no route in the closure signs or broadcasts by itself.              |
| CSRF and transport                 | `rejectCrossSiteWrite` gates dashboard mutations; the browser client sends no credentials anywhere but same-origin `/api/*` (`earn-dashboard-client` throws on any other path); no CORS headers are set.                                                                                                                                                                                                                                                                                                            |
| Injection and link-out             | No markup sink in the closure (the one HTML producer, Shiki's `CodeBlock`, escapes its input); every API-supplied URL (`termsUrl`, onboarding, custody handoff) passes an https-protocol zod check or `isHttpsUrl` before rendering, explorer links are origin-pinned with encoded inputs, all `_blank` links carry `noopener noreferrer`, and the Embed snippets interpolate strategy ids/mints only as `JSON.stringify` literals — a hostile id cannot break out of the generated code.                           |
| Partner example                    | `examples/embedded-yield-bank` pins the fee payer before signing, refuses a signing step that changes message bytes, verifies RPC genesis against the configured cluster before balance reads and signing, and keeps the API key server-side only — patterns partners are meant to copy.                                                                                                                                                                                                                            |
| Storage, clipboard, logs           | `sessionStorage` holds versioned idempotency keys and operation intents only (zod-validated on read, no secrets); clipboard writes are user-initiated public addresses; no token, key or credential is logged anywhere in the closure.                                                                                                                                                                                                                                                                              |

## Low-severity notes, no action

- `getPositionsByIds` (`apps/sdp-api/src/routes/earn/earn-movements.repository.ts`)
  binds organization + environment but not project. Its IDs arrive exclusively from
  reads already fetched under the full triple scope, so no reachable path crosses a
  project boundary; noted as defense-in-depth for a future pass.
- `GET /v1/earn/customer-totals` carries no `meteredQuota`. The dashboard's quotas
  guard RPC-backed reads; this endpoint is database-only over the caller's own tenant
  rows, requires a human session, and strict zod bounds its range (`from ≤ to`, UTC
  days), so the exposure is one authenticated user aggregating their own project.

## Delta since the previous review (2026-12-24)

`6f6af49f1` (stablecoin amounts in dollars) and `d947d8670` (withdrawal as last
transaction) are display-only derivations over already-scoped reads; the
customer-totals feature (`7a02b54ca`) predates that review's baseline. No new
credential surface, no new write route, no new external egress.

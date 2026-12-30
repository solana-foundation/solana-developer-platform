# Treasury Solutions (Markets) security audit — 2026-12-30

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page — the Markets overview and the Earn workspace
(`apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/**`), its dashboard API proxies
(`apps/sdp-web/src/app/api/dashboard/markets/**`, `apps/sdp-web/src/app/api/dashboard/operations/**`,
including the DvP trade actions) and the API-side money paths behind it
(`apps/sdp-api/src/routes/earn/**`, `apps/sdp-api/src/routes/operations/**`,
`apps/sdp-api/src/services/earn/**`, `packages/sdp-{earn,hastra,plume,veda,wisdomtree,kamino,
fee-payment}/**`), audited for loss-of-funds and data-exfiltration risks at `d947d8670`
(`v0.92.0-53`). Two commits have touched the surface since the audit recorded at `74c89163b`
(`6f6af49f1` dollar formatting across Strategies, `d947d8670` the closing withdrawal as a
strategy's last transaction); neither touches money admission, preparation or signing, and both
were reviewed with no loss-of-funds or exfiltration risk found.

## Fixed on this branch (medium)

The previous audit round at `6f6af49f1` produced three findings and fixed them on its own
branch; that fix never landed on main, so the findings were still live here and are re-applied
by this branch:

- **The primary vault-positions read skipped the client boundary schema.** `earn-data.ts`'s
  `requestJson<T>` casts `response.json()` to `T`, and the collection read behind the hero
  figure, the Strategies tab and the withdraw verification (`fetchAllPositionPages`) never
  parsed position rows — unlike the sibling `earnDashboardClient.positions` and
  `.position` paths, which parse every row against `earnCorePositionSchema`. Each page's
  positions, `hasMore` and `nextCursor` are now parsed against that same schema and the read
  refuses on failure, so a malformed or older upstream answer cannot put unvalidated mints,
  wallet identities or amounts on a money surface, and a partial portfolio cannot hide money.
- **The custody approval handoff accepted credential-bearing https URLs.** The local
  `isHttpsUrl` checked only the protocol, so a handoff such as `https://real-provider@attacker
  .example/` passed and the "Open {provider}" button navigated the operator — at the exact
  moment they are approving a movement of money — to a host the provider never named. The
  shared `src/lib/https-url.ts` gate now requires a credential-free https destination, and the
  handoff renders only through it.
- **The deposit-eligibility onboarding link rendered the wire's `url` as a bare `<a href>`.**
  `EarnProviderOnboardingLink` rendered `onboarding.url` with no render-boundary check; the
  discovery client validates the protocol but not credentials. It renders only for a
  credential-free https destination now, like every other API-provided URL on the Earn surface.
  (Today's value is a compile-time constant in `packages/sdp-wisdomtree`, so this is defense in
  depth against the wire contract, not against a live path.)

Unit tests pin each refusal. No API contract changed; the fixes are dashboard-only, so no docs
surfaces move with them beyond this record.

## Verified invariants (re-checked on current main)

- **Money moves through the documented chains.** `POST /v1/earn/withdraw` and `/deposit` keep
  `requireAction("earn.execute") → validateBody → authorize → idempotency`; the withdrawal
  authorizer loads the position in the caller's org+environment scope, checks
  `position.project_id` on owner-address positions, and resolves custody wallets only through
  `listWallets(actor)` + `assertCallerWalletInScope`. The cancel path re-checks the same chain
  and pins the request it takes back (unchanged since the 12-29 audit's verification).
- **The BFF stays allow-list only.** `proxyEarnCore` refuses unknown or repeated query
  parameters, forwards no incoming header bag, requires auth plus `x-project-id`, and
  `encodeURIComponent`s every dynamic segment (positions, position detail, DvP trades, fund,
  reclaim, settle, cancel, mints). The DvP create flow keeps its idempotency key until a trade
  is confirmed and mints keys from `getRandomValues`.
- **Cursor paging cannot hide money.** The shared `fetchAllCursorPages` guard ladder (cursor
  repetition, short-page-with-more, page-limit fallthrough throwing rather than returning a
  prefix) is intact around the now-parsed pages.
- **No exfiltration vectors on the surface.** Fresh sweep on current main: no
  `dangerouslySetInnerHTML`, `eval`, `sendBeacon`, `WebSocket`, `postMessage` or
  `document.write`; both `window.open` calls open with `noopener,noreferrer`; every
  `target="_blank"` link either targets the fixed Explorer/docs origins or goes through the
  credential-free https gates; token logo URLs render only through `isRenderableLogoUrl`
  (credential-free https); no API key, token or secret is interpolated into any snippet, log or
  URL. `usePastedMint` tags each mint answer with its address, so a stale decimals answer can
  never scale another token's amount.

## Observations below the fix bar (low / informational)

- `getByAddress`
  (`apps/sdp-api/src/db/repositories/earn-vault-withdrawal-requests.repository.ts:1252`) still
  selects an open withdrawal request by environment+provider+request_address with no
  organization/project predicate. It has no production caller on current main (tests only), and
  request addresses are provider-derived PDAs unique per vault/owner, so it remains latent — it
  should be scoped (or deleted) before anyone wires it up.
- `sign_in_provider.handoffUrl` is `z.url()` on the wire (any scheme); both current producers
  send `null`. The render gate now refuses anything but credential-free https, but tightening
  the wire schema to `z.url({ protocol: /^https$/ })` would move the check to the boundary that
  owns the type.

## Verification

- `pnpm lint`, `pnpm typecheck`, the full suite via the host's shared test gate
  (`sdp-test-gate pnpm test`), and
  `react-doctor --verbose --scope changed --base origin/main --project sdp-web,sdp-docs` run on
  this tree with the fixes applied.

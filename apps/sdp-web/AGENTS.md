<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Project scope

New ramp provider UI follows `docs/contributing/ramp-provider-safety.md` with
the API integration. Show provider settlement as pending until chain delivery
is verified; never turn a provider webhook alone into completed UI state.

Poll with SWR by passing `refreshInterval` as an inline function each render,
`(data) => interval(data)`. SWR clears a pending poll only when the option
changes, so with a stable function, data that turns terminal through a
`mutate` or another hook on the same key still gets one more request. The
function sees only data SWR fetched, never `fallbackData`: a poll seeded by
the server reads that seed itself while it gets `undefined`. An inline
function restarts the timer on every render, so it suits a short watch that
stops on its own. A poll that never stops keeps a plain number, and a slow
poll on a page that re-renders faster than its cadence (a discovery list, a
live feed with an idle back-off) uses `useCadencedSWR` (`src/lib`), which
passes SWR a number derived from the last read so only a cadence change
restarts the timer.

A poll faster than 10 s sets its own `dedupingInterval` below its cadence.
SWR's poll revalidates with dedupe, and the dashboard dedupes for 10 s
(`DASHBOARD_SWR_CONFIG`), so a 2 s poll otherwise reads every 10 s. SWR
clears the window only after a read lands, so a window equal to the cadence
still drops every other tick. Tests that pass `dedupingInterval: 0` cannot
see this; test a poll's cadence under the dashboard config.

SWR starts a hook's focus throttle (`focusThrottleInterval`, 15 s on the
dashboard) at mount and revalidates on focus from a timer, so a test of focus
reads fires its focus event past that window and the 10 s dedupe, then runs
timers. User-event hangs under plain `vi.useFakeTimers()`: Testing Library
settles each event on a zero-delay timer it advances only under Jest. Use
`vi.useFakeTimers({ shouldAdvanceTime: true })` with
`userEvent.setup({ advanceTimers: vi.advanceTimersByTime })`.

A Base UI Select opens its list in the animation frame after the press, and
`user.click` can return before that frame runs, so a test awaits the options
after clicking a trigger (`findAllByRole("option")`, never `getAllByRole`).

The public pay page (`app/pay/[token]`) reads the API's `/pay/:token` on the
web server, whose one address every payer shares under the API's per-address
limit for link reads (20 a minute, counted apart from the wallet's
`/pay/:token/tx` requests). Anything that reads it again, like the page's
status watch, calls the API from the payer's browser instead, at the public
address from `findPublicSdpApiBaseUrl`: `SDP_API_BASE_URL` can name a host only
the web server resolves.

Dollar totals come from `payments/payments-overview.utils.ts`:
`resolveTotalBalance` sums held rows only and is null when nothing held has a
price, `formatTotalBalance` shows that null as a dash, and
`UnpricedHoldingsHint` sits beside a total that leaves holdings out. Earn receipt tokens count
at their deposit-token value through `useProjectValuedBalances` or `useWalletValuedBalances`
(`src/lib/earn-receipt-tokens.ts`), and every total renders through `UsdTotal`
(`src/components/usd-count-up.tsx`), which holds its place while that valuation reads and then
counts up whole, so Overview, Payments and Wallets show one figure and never a short one first. On
devnet the API prices only well-known tokens, at their mainnet price (SOL is
priced; a mint anyone created stays unpriced). Value a
token by its market price or, for a well-known USD stablecoin, by its mint
(`isWellKnownUsdStableMint`); never by its symbol, since anyone can mint a "USDC".

Use the shared `src/lib/date-format.ts` helpers for instant display and keep
browser cache timestamps in explicitly named Unix-millisecond fields. See the
[timestamp rules](../../docs/contributing/code-standards.md#timestamps).

A date a viewer reads is formatted in their zone, passed as `timeZone`:
`useTimeZone()` in a client component, `await getRequestTimeZone()` on the
server (`src/i18n`). Only a time labelled UTC, for everyone to read alike, passes
`"UTC"`. Left to the environment, the server formats in UTC and
the browser in the viewer's zone, and the page fails to hydrate. The browser
stores its zone in the `sdp-time-zone` cookie so the server renders the next
page in it; without the cookie the server renders UTC and `useTimeZone`
switches to the browser's zone after hydration. A server component cannot
correct itself, so a date a first-time visitor reads (the public pay page's
expiry) renders in a client component. `suppressHydrationWarning` is no fix:
React keeps the server's text and never corrects it.

An age or a deadline a viewer reads ("4 min ago", a lapsed term) computes from
`useClientNow` (`src/lib`), never from `Date.now()` in render: it is null on the
server and in the first client render, so the two agree, and it re-reads the
clock every `intervalMs` while mounted.

A catalog value is a plain `{name}` template: `translate` renders no ICU, and
`src/i18n/messages.unit.test.ts` rejects `plural` or `select` in any catalog. A
count takes a singular key beside its plural one (`entriesOne` beside
`entries`), picked with `count === 1`, in `messages/en` only. A string whose
meaning changes takes a new key: the release job never retranslates an edited
English value whose placeholders still match, so every other language would keep
the old sentence.

Dashboard pages live under `app/(session)/dashboard/[projectId]/`, and the Project comes from the URL alone:

- Server code (pages, server actions, route handlers) calls `createSdpApiClient()`, `requestProjectId()` and `requestProjectHref(path)` from `@/lib/sdp-api`; they read the request's `x-project-id`, which `proxy.ts` sets from the URL. Keep signatures Project-free: no `projectId` parameters, no reads of the selection cookie.
- Browser calls to `/api/*` go through `dashboardRequest` / `dashboardFetch` (`@/lib/dashboard-fetch`).
- Links use `useProjectHref()` (client) or `requestProjectHref()` (server); route comparisons use `useDashboardPathname()`. `src/lib/dashboard-project-links.unit.test.ts` fails a literal `/dashboard/…` link or redirect target; bare `/dashboard` (choose a Project) is the one unscoped target. A page outside a Project (`/`, `/earn`) links to a dashboard page with `dashboardPageHref` (`src/components/homepage/homepage-links.ts`): `/dashboard?return_to=<path>` picks the Project, while `/dashboard/<page>` reads the page's name as a Project id.
- A missing page or an unmatched address inside a Project renders `[projectId]/not-found.tsx` in the shell; the `[...unmatched]` catch-all exists so unmatched URLs reach it instead of the root 404.
- An error no boundary below the root catches (the dashboard layout's member read, the root layout) renders `app/global-error.tsx`, which replaces the root layout's document: it brings `globals.css`, the faces (`APP_FONT_VARIABLES`, `app/fonts.ts`) and `ThemeProvider` itself and draws the dashboard boundary's `ErrorPanel`, so whatever the root layout gives every document goes in both.
- The shell keys its page frame (header and content) by pathname, so a route change replaces the frame rather than moving it. Whatever a page adds to the header after it mounts must not change the header's height: a title mark is held by the route's `titleMark`, controls a page portals into the tab row (`DashboardHeaderTabsTrailing`) get a placeholder in the route's skeleton, header actions a page sets through `DashboardPageTitle` are held by the route's `actionPlaceholder` for members with its capability (a phone gives actions a row of their own), and a count a page sets beside a tab (`useHeaderTabCount`) is drawn on the label's line, so it adds no height.
- A page whose views are `?tab=` tabs resolves its own from `useDashboardTab()` (`src/lib/dashboard-url-state.ts`) and treats a `?tab=` it does not own as its default tab; `selectActiveDashboardTab` does this for a list of tab entries. A pathname change keeps the URL's `?tab=`, so Back returns to the tab you left. The server renders the tab the request names (`DashboardUrlStateProvider` in the Project layout seeds the URL store with the request's search), so every tab renders on the server: keep `window`, storage and media queries out of render. A link to a sibling tab is a `DashboardTabLink`, which switches in place like the header strip, with no server round trip.
- The shell sizes itself in `dvh` (`h-dvh`, `min-h-dvh`), never `h-screen`: a phone browser's `vh` is its height with the toolbars hidden, so a locked page (a flow's footer) sat under the toolbar.
- Tests mock with `vi.mock("next/navigation", () => import("@/test/next-navigation"))` and `vi.mock("next/headers", () => import("@/test/next-headers"))`, plus `vi.mock("next/cache", () => import("@/test/next-cache"))` where a server action revalidates; fixtures live in `src/test/`.

A button whose action is running takes `loading` and keeps its words: the
design-system button spins in place at its own width, so there is no "…ing"
label and no busy variant; `disabled` stays for a button that is not ready. A
test finds it by its words plus the spinner's ("Save Loading"), so match the
start of the name and assert `aria-busy`. jsdom still runs a loading button's
`onClick` (in a browser the button's `pointer-events-none` and Base UI's
Enter/Space handling stop the press), so a test shows a blocked press through
`aria-disabled`, not by clicking again. A test that ends with a transition
still pending holds every later one in its file (React 19 entangles async
transitions), so one stale assertion can fail the whole file. A flow's new
step fades in through `useStepFade` (`src/lib`), which `WizardFrame` applies
for every flow it frames; both it and `Modal`'s entrance come from
`@sdp/ui/motion` and stay off under reduced motion.

A flow that lands on a record says how it went on that record, not in a toast.
On Earn strategy records, Deposit and Withdraw hand accepted work to a toast
as they close. Withdraw from the holdings table does the same
(`markets/earn/CLAUDE.md`, Submission toasts). A
toast shown from a flow sits above its footer (`--app-toast-offset-bottom`);
once the flow navigates away it drops to the toaster's 16px corner, under the
pointer that pressed the primary action and over the record's own actions, and
sonner holds a hovered toast open (HOO-2615). The new-request page leaves
`noteCreatedRequestLink` for the request's page, whose Copy link reads Copied,
or a line under the link says the copy failed. A clipboard write of text an
answer brings, like that link, starts inside the press with `copyPendingText`
(`src/lib`): Safari refuses a write that starts after an `await`.

The public pages (`/`, `/earn`) stand in `SiteFrame` (`src/components/homepage`):
one bar, one footer and one palette. The Earn page exists only where the release
channel runs Earn, so promoting Earn to `stable` publishes it at
platform.solana.com/earn, turns the bar's and the footer's Markets link into it
and names it as the page search engines list (`release-gate.ts`). It names only
strategies, providers and stablecoins on the Earn shelf, in its pictures too: all
three come from `earn-landing/strategies.ts`, whose test looks each strategy up on
the shelf with the coin it takes, and the page's own test fails on an off-shelf
provider's name.

A public page is a visitor's first load, so it carries only what it uses:

- The root layout sends the browser `publicMessages` (`src/i18n/public-messages.ts`), a small part
  of the catalog. The `(session)` layout sends the rest and holds the toaster, so a toast needs a
  signed-in page. A public page's browser code reads its text through `usePublicTranslations`,
  whose keys are the ones it is sent; `public-messages.unit.test.ts` fails on a `useTranslations`
  there.
- `not-found.tsx` and `global-error.tsx` are in every page's first load. They take
  `buttonClassName` (`@sdp/ui/button-class`), not `Button`, and never the whole catalog.
- Code few visitors reach (the contact form, the language menu) is imported ahead of the click and
  rendered once it has arrived, not through `React.lazy`: that throws a failed load at the nearest
  error boundary, and outside `(session)` the only one replaces the whole page.
- A loop, and a scene whose parts take turns (`useTurns`), stops while it is off screen
  (`LoopGate`, `useLoops`) and animates only `transform` and `opacity`, which the browser does
  without painting. To light a part up, fade in a second drawing of it instead of its color. The
  homepage's own scenes are older and still repaint while they are on screen.

The production build loads CSS modules in another order than the dev server, so
of two rules with equal specificity in different modules, one can win on dev and
the other in production. Override another module's rule by naming the parent too
(`.card .link`) or through a variable that rule reads, and check a restyled page
on `next build` and `next start`, not on dev alone. That order spans pages: a
component imported into a second page brings its CSS module there and can reorder
the first page's rules, so check both.

Run the unit suite on Node 24.24.0, the version CI pins. On Node 26 every test
that touches `localStorage` or `sessionStorage` fails with "Cannot read
properties of undefined (reading 'clear')", although `engines` allows it.

# Stage smoke

Pull-request CI never runs the `gcp-read-only` Playwright project (`playwright/tests/gcp-read-only-*.e2e.spec.ts`). It runs after each merge against the deployed stage dashboard, and a red run holds the production API and web release until a later merge goes green. A change that renames something these specs select (a link's name, a heading) updates them in the same pull request.

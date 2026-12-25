# @sdp/ui

The dashboard's UI primitives: buttons, inputs, selects, the combobox, modals,
tables, tooltips, badges, the date and time fields, list toolbars, skeletons and the rest. They
wrap `@solana/design-system` where it has a component and are styled with Tailwind v4 utilities
over `@sdp/design-tokens`. They live apart from `apps/sdp-web` so a Storybook can render them
without the app.

The package ships TypeScript source, like the other `@sdp/*` packages. Each file is its own
subpath export: `@sdp/ui/button`, `@sdp/ui/modal`, `@sdp/ui/date-picker`, and so on.

## What the host provides

The primitives import nothing from an app. What they need from one comes in through a provider
or a prop:

| Need                                                                 | How it arrives                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built-in labels (close, pagination, picker footers, combobox states) | `UiI18nProvider` from `@sdp/ui/i18n`, with a `locale` and a `translate(key, values)`. The keys (`UiMessageKey`) are sdp-web's `Shared.SharedComponents.*` catalog keys, so the package carries no copy. Without a provider a label renders as its key and dates format in English. |
| Router links                                                         | `ActionTile` takes a `linkComponent` (an anchor by default).                                                                                                                                                                                                                       |
| Class merging                                                        | `cn` from `@sdp/ui/cn`, tailwind-merge extended with the token scales.                                                                                                                                                                                                             |

## How sdp-web wires it

- `I18nProvider` (`apps/sdp-web/src/i18n/provider.tsx`) renders `UiI18nProvider` with the app's
  catalog, so every tree that has the app's translations, tests included, has the primitives'.
- The app imports each primitive from its subpath (`@sdp/ui/button`, `@sdp/ui/cn`, ...); it
  keeps no re-export copies (ADR 0010). The one wrapper is
  `apps/sdp-web/src/components/ui/action-tile.tsx`, which passes `next/link` as the tile's
  `linkComponent`.
- `apps/sdp-web/src/app/globals.css` adds `@source` for `packages/sdp-ui/src`, so Tailwind
  generates the classes the primitives use.

`motion` holds the one entrance a dialog or a flow's step plays (`playEntrance`): 150 ms,
ease-out, compositor properties only, with nothing left on the element afterwards and nothing
under reduced motion. `Modal` opens with it, except when it takes over from a dialog that closed
a moment before, so a loading dialog giving way to the real one does not blink its backdrop.
Dialogs still close at once: callers often derive `isOpen` from the state their content reads.
It also holds the design's mark on something just made (`playMark`): the tile's paper held for
55% of 1.4 s, then cleared, on an element with no background of its own, under the same
reduced-motion rule. A payment request's page marks the link the new-request page opened it
with. `REVEAL_TRANSITION` is a disclosure's open and close, on the slow duration and ease-out
tokens: `HeightReveal` runs it, still under reduced motion; a chevron turns with it in CSS
(`duration-(--motion-duration-slow) ease-reveal`, also still under reduced motion).

`button-class` holds a button's look as classes alone (`buttonClassName`), for a link or a plain
`<button>` on a screen every page loads, such as a 404 or a crash: `Button` itself brings the
design system's motion library. `Button asChild` draws with the same classes.

`shiki-code` holds the Shiki highlighting every code surface shares, with the one css-variables
theme. `code-block` and `paginated-footer` stay in sdp-web: the first still reads the app's
translations and `useCopy`, the second reads and writes the dashboard's URL state.

## Scripts

```sh
pnpm --filter @sdp/ui typecheck
pnpm --filter @sdp/ui test   # vitest; suites that need a DOM opt into jsdom per file
pnpm --filter @sdp/ui lint
```

Suites that render labels wrap the component in `EnglishUiI18nProvider`
(`src/testing/english-ui-i18n.tsx`), which holds sdp-web's English values for those keys.

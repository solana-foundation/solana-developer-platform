# Verified invariant: the private-preview admission gate

**Module:** `packages/sdp-types/src/release-channels.ts`
**Tool:** [LemmaScript](https://github.com/midspiral/LemmaScript) 0.6.28, Dafny backend
**Status:** 7/7 contracts verified (`Dafny program verifier finished with 7 verified, 0 errors`)

## The invariant

ADR 0005 ("Private preview") restricts who may use a `beta` module on a `stable`
deployment. The gate that enforces it, `isModuleOpenToOrganization`, must satisfy —
for **every** release channel, module, allowlist and maturity table, with no
assumptions on their values:

1. **Allowlist-scoped admission.** The gate admits an organization only if the
   release channel serves the module to everyone, **or** the organization's
   allowlist names that module (for `markets`: names `earn` or `dvp`, the
   sub-modules a market follows).
2. **Fail-closed.** With an absent or empty allowlist, the gate's answer equals
   the release channel's own surface exactly — an unauthenticated allowlist
   admits nothing beyond it.
3. **Stable-only previews.** Any admission beyond the channel's surface happens
   on a `stable` deployment only; `beta` and `experimental` deployments never
   add admission on top of their own surface.
4. **Previewable modules only.** Beyond-surface admission goes through
   `isModuleInPrivatePreview` — `custody` and `ramps` (which follow their
   providers, so a preview can never name them) are structurally excluded.

This matters because the allowlist arrives from authentication (Clerk
`private_metadata.sdp.previewModules`): the invariant is the security boundary
between "the deployment's public surface" and "what one organization was
explicitly allowlisted for".

## What was proven vs. what is tested

The proof models three things as opaque (deterministic) axioms via `//@ extern`;
each is pinned to its runtime counterpart by `release-channels-gate.test.ts`
(their doc comments name this file):

| Model piece                                      | Why opaque                                                                                                   | Runtime guarantee                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isModuleInReleaseChannel` (the channel surface) | its custody/ramp branches walk provider id lists the model cannot represent (string tuples vs. id datatypes) | its `markets` branch is restated as the extern's `ensures` (a 3-line restatement of the skipped body); the surface's own correctness is covered by the release-channel leak-scan tests (`apps/sdp-api/src/openapi/spec.test.ts`) and `apps/sdp-api/src/lib/release-channels-gate.test.ts` |
| `moduleMaturity` (the maturity reading)          | the verifier drops object-literal tables                                                                     | the pin test checks the preview answers against `SDP_MODULE_MATURITY` for every module and channel                                                                                                                                                                                        |
| `SDP_RELEASE_CHANNEL_NAMES`' order               | tuple consts model as `seq<string>`                                                                          | `maturity()` is spelled as a match; the pin test checks every rank against the array's order                                                                                                                                                                                              |

Proven outright (no trust): the gate's four properties above, the recursion
structure (markets → earn/dvp), the previewable-module switch sets, and
`isSdpPreviewableModule`'s membership test.

No `//@ assume` was used anywhere; the only trusted statements are the three
extern contracts above, each pinned by a test.

## Behavior-preserving refactor

The runtime changes are all equivalence-preserving and each is commented at the
site:

- `maturity()`: `indexOf` over the names array → an explicit match (same ranks).
- `isSdpPreviewableModule()`: `Object.hasOwn(SDP_MODULE_MATURITY, value)` →
  membership in `PREVIEWABLE_MODULE_KEYS`, a new exported const spelling the
  table's keys; `SDP_MODULE_MATURITY`'s `satisfies` clause pins the list to the
  table in both directions at compile time.
- `isModuleInPrivatePreview()` / `isModuleOpenToOrganization()`: the
  `isSdpPreviewableModule` guard → an equivalent match over
  `PREVIEWABLE_MODULE_KEYS` (the guard is exactly true for those cases; pinned).
- The maturity table is read through a named `moduleMaturity()` function
  (same indexing).

## Re-running

```sh
npm install -g lemmascript@latest   # 0.6.28
lsc check --backend=dafny packages/sdp-types/src/release-channels.ts
```

Dafny ≥ 4 must be on `PATH` (the repo's toolchain lives at
`~/toolchain/dafny`). `lsc regen --backend=dafny <file>` regenerates
`release-channels.dfy.gen` and three-way-merges the proof additions into
`release-channels.dfy` — never edit the `.gen` file, and never delete the
`.dfy` file (it holds the proof work). The diff from `.dfy.gen` to `.dfy` must
stay additions-only; `lsc check` fails on anything else. CI verifies the same
set via `LemmaScript-files.txt` at the repo root.

The pin tests run with the normal suite:

```sh
/home/cutbow/ray-dev-agents/target/release/sdp-test-gate pnpm --filter @sdp/api test -- src/lib/release-channels-gate.test.ts
```

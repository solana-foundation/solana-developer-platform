# Verified invariant: the private-preview gate fails closed

`packages/sdp-types/src/release-channel-gate.ts` is formally verified with
[LemmaScript](https://lemmascript.org) (Dafny backend). This file names the
invariant, what exactly is proven, and how to re-run the proof.

## The invariant

`isModuleOpenToOrganization` (`packages/sdp-types/src/release-channels.ts`) is
the one predicate a deployment consults before serving a module to an
organization — authentication, every module router, provider admission, API
key grants and the signing waists all go through it (ADR 0005,
`docs/decisions/0005-release-channels.md`, "Amended 2026-12-02: private
preview"). A bug here would serve a module a deployment does not yet run for
everyone — an unreleased module that can move mainnet money for allowlisted
organizations — to an organization that was never allowlisted.

The invariant, machine-checked for **all** release channels, modules,
allowlists, maturity tables and channel orderings:

> **The gate fails closed.** It grants a module to an organization only when
> the module is in the deployment's release channel, or the module is in
> private preview there and the organization's allowlist names it. A preview
> never reaches anything but a `beta`-maturity module (per the maturity
> table), and never a non-`stable` deployment. So an allowlist can never
> widen access beyond the channel and its previews: no allowlist grants
> nothing, a module whose maturity is not `beta` is never allowlistable, and
> allowlists are inert off a `stable` deployment.

The `//@ ensures` clauses on the three verified functions are that statement:

- `isModuleOpenToOrganizationGate`:
  - `\result ==> moduleInChannel(module) || isModuleInPrivatePreviewGate(...)` —
    the master invariant (an allowlist admits only a private-preview module);
  - plus three corollaries: off-channel grants happen only on a `stable`
    deployment, name a `beta`-maturity module, and require a nonempty
    allowlist.
- `isModuleInPrivatePreviewGate`: a preview implies a `stable` channel, and
  away from `markets` a module the table marks `beta`.
- `isModuleInReleaseChannelGate`: the channel-membership rule the gate
  consults, including `markets` following its Earn/DvP sub-modules.

## What is proven vs. what is tested

**Proven** (Dafny, all inputs, no assumptions beyond the model below): the
decision structure of the three functions — no input can take the allowlist
path anywhere but a private-preview module on a `stable` deployment, for
**every** maturity table, channel ordering and provider aggregation passed in.
The proof runs on the same functions the platform executes: `release-channels.ts`
delegates `isModuleInReleaseChannel`, `isModuleInPrivatePreview` and
`isModuleOpenToOrganization` to these cores.

**Data, not proven:** the _contents_ of `SDP_MODULE_MATURITY` (which module
has which maturity) are plain data passed to the verified core, as are
`SDP_RELEASE_CHANNEL_NAMES` and the custody/Ramps provider aggregation. Their
correctness rests on the compile-time `satisfies` checks and review — that is
what "a one-line change here" means in ADR 0005.

**Modeling assumptions** (the cost of verifying a TypeScript program):

- Module, channel and allowlist entries are modeled as unbounded strings, not
  TypeScript literal unions — matching the runtime, where an allowlist arrives
  from Clerk organization metadata as untrusted strings and the unions only
  narrow call sites. The theorem therefore quantifies over a wider space than
  the type system admits.
- `record[string]` lookups model JavaScript property reads with a
  missing-key guard (`module in maturity && maturity[module] === "beta"`),
  which is exactly the JavaScript semantics for missing keys
  (`undefined === "beta"` is `false`). Prototype pollution of the table object
  is outside the model; the table is a module literal and lookups come from
  `SdpModule`-typed call sites.
- The extracted arithmetic (array `indexOf` for the channel order) is the
  toolchain's integer model of it; the number of channels is small and fixed.

**Regression-tested** (not proven): the delegation in `release-channels.ts`
was checked equivalent to the pre-refactor implementation over the entire
concrete input space (3 channels x 9 modules x 4 ramp tables x 65 allowlist
shapes, 7236 comparisons), and the API's release-channel suites
(`apps/sdp-api/src/routes/release-channels.test.ts`,
`earn.private-preview.test.ts`, `route-modules.test.ts`) pin the HTTP-level
behavior.

## Re-running the proof

```sh
# one-time setup: the toolchain (lsc) and Dafny >= 4.x
pnpm add -g lemmascript@latest     # 0.6.24 as of December 2026 (never npm in this repo)
# Dafny: https://dafny-lang.readthedocs.io — put `dafny` on PATH

# from the repository root — verifies the annotated file
lsc check --backend=dafny packages/sdp-types/src/release-channel-gate.ts

# or batch over every verified file (currently just the gate):
lsc check
```

Expected output ends with `Dafny program verifier finished with 10 verified,
0 errors`.

## Editing the verified code

- `release-channel-gate.ts` is the TypeScript source of truth; its `//@ `
  annotations (`verify`, `contract`, `ensures`, `decreases`) carry the
  specification. Adding `//@ assume` there would be a trusted, unchecked
  assumption — don't.
- `.dfy.gen` is generated — never edit it. `.dfy` is the proof file: generated
  text plus the proof additions below the "Proof additions" marker (currently
  `gateFailClosed`, the induction that discharges the `markets` recursion).
  After changing the TypeScript, run
  `lsc regen --backend=dafny packages/sdp-types/src/release-channel-gate.ts`
  to three-way-merge the proof file — never delete the `.dfy`, that drops all
  proof work, and keep its diff against the fresh `.dfy.gen` additions-only.

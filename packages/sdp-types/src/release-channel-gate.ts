/**
 * The private-preview gate, isolated for formal verification (LemmaScript).
 *
 * `isModuleOpenToOrganization` in `./release-channels` is the one predicate a
 * deployment consults before serving a module to an organization (ADR 0005,
 * "Release channels", amended 2026-12-02: private preview). This module holds
 * that gate's decision core — the gate, the private-preview rule and the
 * release-channel membership test — as pure functions over plain strings, so
 * the LemmaScript toolchain (`lsc check --backend=dafny`) verifies them:
 *
 * - Modules, channels and allowlist entries are `string` because that is what
 *   the gate runs on: the TypeScript unions narrow the call sites, while an
 *   allowlist arrives from Clerk organization metadata as untrusted strings.
 * - The maturity table, the channel order and the custody/Ramps provider
 *   aggregation are parameters, so the theorem holds for every table, every
 *   channel ordering and every provider aggregation, not just today's.
 *   `./release-channels` passes the real ones.
 *
 * The verified invariant (ADR 0005: "isModuleOpenToOrganization is the one
 * predicate. It fails closed."):
 *
 *   The gate grants a module to an organization only when the module is in the
 *   deployment's release channel, or the module is in private preview there
 *   and the organization's allowlist names it. A preview never reaches
 *   anything but a `beta`-maturity module (per the table), and never a
 *   non-`stable` deployment. So an allowlist can never widen access beyond
 *   the channel and its previews: no allowlist grants nothing, a module whose
 *   maturity is not `beta` is never allowlistable, and allowlists are inert
 *   off a `stable` deployment.
 *
 * The `ensures` clauses on the three functions are exactly that statement,
 * machine-checked for all inputs. See `packages/sdp-types/VERIFICATION.md`
 * for what is proven, what is data, and how to re-run the proof:
 *
 *   lsc check --backend=dafny packages/sdp-types/src/release-channel-gate.ts
 *
 * (or `lsc check` from the repo root, which batches over
 * `LemmaScript-files.txt`). The `.dfy.gen` file is generated; the `.dfy` file
 * holds the proof additions and is the source of truth — refresh it with
 * `lsc regen --backend=dafny` after editing this file, never by hand.
 */

/** Whether a custody or Ramps provider aggregation puts the aggregate module in the release channel. */
export type AggregateInChannel = (module: string) => boolean;

/**
 * Whether a deployment's release channel runs `module`.
 *
 * `maturity` is the module maturity table (`SDP_MODULE_MATURITY`) and
 * `channelOrder` the channel names least-to-most mature
 * (`SDP_RELEASE_CHANNEL_NAMES`), read as data: a module with no maturity of
 * its own runs only when its aggregation says so, and a module with one runs
 * when its maturity is at least the deployment's channel. `aggregateInChannel`
 * is consulted only for `"custody"` and `"ramps"` — the two modules that
 * follow their providers rather than a maturity of their own.
 */
export function isModuleInReleaseChannelGate(
  maturity: Record<string, string>,
  channelOrder: readonly string[],
  aggregateInChannel: AggregateInChannel,
  channel: string,
  module: string
): boolean {
  //@ verify
  //@ decreases module === "markets" ? 1 : 0
  if (module === "custody" || module === "ramps") {
    return aggregateInChannel(module);
  }
  if (module === "markets") {
    return (
      isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, "earn") ||
      isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, "dvp")
    );
  }
  const level: string | undefined = maturity[module];
  if (level === undefined) return false;
  return channelOrder.indexOf(level) >= channelOrder.indexOf(channel);
}

/**
 * Whether a deployment serves `module` as a private preview: a `beta` module
 * on a `stable` deployment, open only to allowlisted organizations (ADR 0005).
 * `markets` is in preview when its Earn or DvP sub-module is.
 *
 * A module absent from `maturity` has no maturity of its own and is never in
 * preview, so the guarded table lookup below is exactly the
 * `isSdpPreviewableModule(module) && SDP_MODULE_MATURITY[module] === "beta"`
 * it replaces.
 */
export function isModuleInPrivatePreviewGate(
  maturity: Record<string, string>,
  channel: string,
  module: string
): boolean {
  //@ verify
  //@ contract Private preview is a beta-maturity module on a stable deployment; markets follows its sub-modules.
  //@ decreases module === "markets" ? 1 : 0
  //@ ensures \result ==> channel === "stable"
  //@ ensures \result && module !== "markets" ==> module in maturity && maturity[module] === "beta"
  if (channel !== "stable") return false;
  if (module === "markets") {
    return (
      isModuleInPrivatePreviewGate(maturity, channel, "earn") ||
      isModuleInPrivatePreviewGate(maturity, channel, "dvp")
    );
  }
  return maturity[module] === "beta";
}

/**
 * Whether an organization may use `module` on a deployment: the release
 * channel runs it for everyone, or it is in private preview there and the
 * organization's allowlist names it. No allowlist grants nothing, so a request
 * no organization authenticated is never admitted to a preview.
 *
 * @param maturity - The module maturity table (`SDP_MODULE_MATURITY`).
 * @param channelOrder - The channel names least to most mature (`SDP_RELEASE_CHANNEL_NAMES`).
 * @param aggregateInChannel - The custody/Ramps provider aggregation; consulted only for `"custody"` and `"ramps"`.
 * @param channel - The deployment's release channel.
 * @param module - The module.
 * @param previewModules - The organization's private preview allowlist, or undefined.
 */
export function isModuleOpenToOrganizationGate(
  maturity: Record<string, string>,
  channelOrder: readonly string[],
  aggregateInChannel: AggregateInChannel,
  channel: string,
  module: string,
  previewModules: readonly string[] | undefined
): boolean {
  //@ verify
  //@ contract The gate fails closed: an allowlist admits only a private-preview module, and nothing else.
  //@ decreases module === "markets" ? 1 : 0
  //@ ensures \result ==> isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, module) || isModuleInPrivatePreviewGate(maturity, channel, module)
  //@ ensures \result && !isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, module) ==> channel === "stable"
  //@ ensures \result && !isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, module) && module !== "markets" ==> module in maturity && maturity[module] === "beta"
  //@ ensures \result && !isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, module) ==> previewModules !== undefined && previewModules.length > 0
  if (isModuleInReleaseChannelGate(maturity, channelOrder, aggregateInChannel, channel, module)) {
    return true;
  }
  if (previewModules === undefined || previewModules.length === 0) return false;
  if (module === "markets") {
    return (
      isModuleOpenToOrganizationGate(
        maturity,
        channelOrder,
        aggregateInChannel,
        channel,
        "earn",
        previewModules
      ) ||
      isModuleOpenToOrganizationGate(
        maturity,
        channelOrder,
        aggregateInChannel,
        channel,
        "dvp",
        previewModules
      )
    );
  }
  return isModuleInPrivatePreviewGate(maturity, channel, module) && previewModules.includes(module);
}

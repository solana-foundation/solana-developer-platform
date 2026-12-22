import {
  type Action,
  type ActionModule,
  type ActionVerb,
  API_KEY_GRANTABLE_ACTIONS,
  actionModuleOf,
  actionVerbOf,
  grantsCoverAction,
  isAction,
  isActionInReleaseChannel,
  normalizeGrants,
} from "@sdp/types/actions";
import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import type { SdpModule } from "@sdp/types/release-channels";
import { parseBrowserDateTimePickerValue } from "@/lib/date-format";
import { invalidAllowedIps } from "@/lib/ip-allowlist-input";

export interface ApiKeyAuthoringDraft {
  name: string;
  /** The expiry instant in UTC, or empty when the key has no scheduled expiry. */
  expiresAt: string;
  walletScope: ApiKeyWalletScope;
  /** Custody wallet ids (`custody_wallets.id`) a selected key may sign with. */
  selectedWalletIds: string[];
  /** The key's explicit grants, in registry order. */
  grants: Action[];
  /** The key's IP allowlist as typed: one address or CIDR range per line. */
  allowedIps: string;
}

/**
 * The actions this deployment lets a key be granted: every grantable action
 * whose routes run in its release channel (`core` always does). Computed on
 * the server, where the channel is known, and passed to the picker.
 */
export function grantableActionsInChannel(
  isModuleInChannel: (module: SdpModule) => boolean
): Action[] {
  return API_KEY_GRANTABLE_ACTIONS.filter((action) =>
    isActionInReleaseChannel(action, isModuleInChannel)
  );
}

/** One picker row: a module and the verbs a key may be granted on it here. */
export interface GrantModuleRow {
  module: ActionModule;
  actions: Action[];
}

/** The offered actions grouped by module, in registry order. */
export function grantModuleRows(offered: readonly Action[]): GrantModuleRow[] {
  const rows: GrantModuleRow[] = [];
  for (const action of offered) {
    const module = actionModuleOf(action);
    const row = rows.find((candidate) => candidate.module === module);
    if (row) row.actions.push(action);
    else rows.push({ module, actions: [action] });
  }
  return rows;
}

/** A verb toggle's state: held, included by the module's manage or execute, or off. */
export type GrantToggleState = "on" | "implied" | "off";

export function grantToggleState(grants: readonly Action[], action: Action): GrantToggleState {
  if (grants.includes(action)) return "on";
  return grantsCoverAction(grants, action) ? "implied" : "off";
}

/**
 * Drops a module's `read` wherever the same module's `manage` or `execute` is
 * held: it is included, so storing it too would only make the list noisier.
 */
function withoutIncludedReads(grants: readonly Action[]): Action[] {
  return normalizeGrants(
    grants.filter(
      (grant) =>
        actionVerbOf(grant) !== "read" ||
        !grantsCoverAction(
          grants.filter((other) => other !== grant),
          grant
        )
    )
  );
}

/**
 * Turns one action on or off. Each verb is its own toggle, so a module can
 * hold both `manage` and `execute`. `read` is never stored next to the
 * module's `manage` or `execute`, which include it; an included read cannot
 * be turned off on its own. Turning off a module's last `manage` or
 * `execute` leaves its `read`: unticking a write narrows the key to reading
 * that module rather than dropping it. Other verbs (issuance `enforce` and
 * `authority`) include nothing, so a read stays next to them.
 */
export function toggleGrant(grants: readonly Action[], action: Action): Action[] {
  const module = actionModuleOf(action);
  if (grants.includes(action)) {
    const next = grants.filter((grant) => grant !== action);
    const read = `${module}.read`;
    if (
      action !== read &&
      isAction(read) &&
      API_KEY_GRANTABLE_ACTIONS.includes(read) &&
      grantsCoverAction(grants, read) &&
      !grantsCoverAction(next, read)
    ) {
      return normalizeGrants([...next, read]);
    }
    return next;
  }
  return withoutIncludedReads([...grants, action]);
}

/**
 * The held grants this deployment does not offer (a module its release
 * channel no longer runs). The picker cannot tick them, so it shows them
 * read-only and keeps them through "Everything" and "Clear all"; the API
 * accepts a grant the key already holds even when it is out of channel.
 */
export function heldGrantsNotOffered(
  grants: readonly Action[],
  offered: readonly Action[]
): Action[] {
  return normalizeGrants(grants.filter((grant) => !offered.includes(grant)));
}

/** Clears every grant on one module. */
export function clearModuleGrants(grants: readonly Action[], module: ActionModule): Action[] {
  return grants.filter((grant) => actionModuleOf(grant) !== module);
}

/** "Clear all": every offered grant off; ones the picker cannot show are kept. */
export function clearOfferedGrants(
  grants: readonly Action[],
  offered: readonly Action[]
): Action[] {
  return heldGrantsNotOffered(grants, offered);
}

/**
 * "Everything": every offered action, written out. Reads a module's
 * `manage` or `execute` includes are not stored, and grants the picker cannot
 * show are kept. What is stored is this explicit list, so an action added to
 * SDP later reaches no existing key.
 */
export function everythingGrants(
  offered: readonly Action[],
  current: readonly Action[] = []
): Action[] {
  return withoutIncludedReads([...offered, ...heldGrantsNotOffered(current, offered)]);
}

/** The verbs held on each module, an included read listed too, for summaries. */
export function summarizeGrants(
  grants: readonly Action[]
): { module: ActionModule; verbs: ActionVerb[] }[] {
  const held = normalizeGrants(grants);
  const rows: { module: ActionModule; verbs: ActionVerb[] }[] = [];
  for (const action of API_KEY_GRANTABLE_ACTIONS) {
    if (!grantsCoverAction(held, action)) continue;
    const module = actionModuleOf(action);
    const row = rows.find((candidate) => candidate.module === module);
    if (row) row.verbs.push(actionVerbOf(action));
    else rows.push({ module, verbs: [actionVerbOf(action)] });
  }
  return rows;
}

export type EndpointWalletPayload =
  | { walletScope: "all" }
  | { walletScope: "selected"; walletIds: string[] };

/** The API's wallet fields: the scope, and for a selected key its custody wallet ids. */
export function buildEndpointWalletPayload(
  draft: Pick<ApiKeyAuthoringDraft, "walletScope" | "selectedWalletIds">
): EndpointWalletPayload {
  if (draft.walletScope === "all") {
    return { walletScope: "all" };
  }
  return { walletScope: "selected", walletIds: Array.from(new Set(draft.selectedWalletIds)) };
}

export const API_KEY_ACCESS_PRESETS = ["read_only", "developer", "admin"] as const;

export type ApiKeyAccessPreset = (typeof API_KEY_ACCESS_PRESETS)[number];

export type ApiKeyAccessRole = ApiKeyAccessPreset | "custom";

function presetHoldsVerb(preset: ApiKeyAccessPreset, verb: ActionVerb): boolean {
  switch (preset) {
    case "read_only":
      return verb === "read";
    case "developer":
      return verb === "read" || verb === "manage";
    case "admin":
      return true;
    default: {
      const unknownPreset: never = preset;
      throw new Error(`Unknown API key access preset: ${String(unknownPreset)}`);
    }
  }
}

export function accessPresetGrants(
  preset: ApiKeyAccessPreset,
  offered: readonly Action[]
): Action[] {
  return withoutIncludedReads(
    offered.filter((action) => presetHoldsVerb(preset, actionVerbOf(action)))
  );
}

function sameGrants(left: readonly Action[], right: readonly Action[]): boolean {
  return left.length === right.length && left.every((grant, index) => grant === right[index]);
}

export function accessRoleOf(
  grants: readonly Action[],
  offered: readonly Action[]
): ApiKeyAccessRole {
  if (grants.length === 0) return "custom";
  const held = withoutIncludedReads(grants);
  const preset = API_KEY_ACCESS_PRESETS.find((candidate) =>
    sameGrants(held, accessPresetGrants(candidate, offered))
  );
  return preset === undefined ? "custom" : preset;
}

export const API_KEY_WALLET_CHOICES = ["all", "selected", "none"] as const;

export type ApiKeyWalletChoice = (typeof API_KEY_WALLET_CHOICES)[number];

export type ApiKeyWalletAccess =
  | { kind: "unchosen" }
  | { kind: "all" }
  | { kind: "selected"; walletIds: string[] }
  | { kind: "none" };

export function walletAccessOfKey(key: {
  walletScope: ApiKeyWalletScope;
  walletIds: string[];
}): ApiKeyWalletAccess {
  switch (key.walletScope) {
    case "all":
      return { kind: "all" };
    case "selected":
      return key.walletIds.length === 0
        ? { kind: "none" }
        : { kind: "selected", walletIds: key.walletIds };
    default: {
      const unknownScope: never = key.walletScope;
      throw new Error(`Unknown wallet scope: ${String(unknownScope)}`);
    }
  }
}

export function withWalletScope(
  access: ApiKeyWalletAccess,
  choice: ApiKeyWalletChoice
): ApiKeyWalletAccess {
  switch (choice) {
    case "all":
      return { kind: "all" };
    case "selected":
      return access.kind === "selected" ? access : { kind: "selected", walletIds: [] };
    case "none":
      return { kind: "none" };
    default: {
      const unknownChoice: never = choice;
      throw new Error(`Unknown wallet choice: ${String(unknownChoice)}`);
    }
  }
}

export type ApiKeyWalletAccessResolution =
  | { kind: "ready"; walletScope: ApiKeyWalletScope; selectedWalletIds: string[] }
  | { kind: "incomplete" };

export function resolveWalletAccess(access: ApiKeyWalletAccess): ApiKeyWalletAccessResolution {
  switch (access.kind) {
    case "unchosen":
      return { kind: "incomplete" };
    case "all":
      return { kind: "ready", walletScope: "all", selectedWalletIds: [] };
    case "selected":
      return { kind: "ready", walletScope: "selected", selectedWalletIds: access.walletIds };
    case "none":
      return { kind: "ready", walletScope: "selected", selectedWalletIds: [] };
    default: {
      const unknownAccess: never = access;
      throw new Error(`Unknown wallet access: ${JSON.stringify(unknownAccess)}`);
    }
  }
}

export const API_KEY_EXPIRY_PRESET_DAYS = [30, 90, 365] as const;

export type ApiKeyExpiryPresetDays = (typeof API_KEY_EXPIRY_PRESET_DAYS)[number];

export type ApiKeyExpiryChoice =
  | { kind: "preset"; days: ApiKeyExpiryPresetDays }
  | { kind: "custom"; wallTime: string | null }
  | { kind: "never" };

export type ApiKeyExpiryResolution =
  | { kind: "at"; expiresAt: string }
  | { kind: "never" }
  | { kind: "unset" }
  | { kind: "invalid" }
  | { kind: "notInFuture" };

const DAY_MS = 86_400_000;

export function resolveApiKeyExpiry(
  choice: ApiKeyExpiryChoice,
  nowMs: number
): ApiKeyExpiryResolution {
  switch (choice.kind) {
    case "preset":
      return { kind: "at", expiresAt: new Date(nowMs + choice.days * DAY_MS).toISOString() };
    case "never":
      return { kind: "never" };
    case "custom": {
      if (choice.wallTime === null) return { kind: "unset" };
      const expiresAt = parseBrowserDateTimePickerValue(choice.wallTime);
      if (expiresAt === null) return { kind: "invalid" };
      return Date.parse(expiresAt) > nowMs ? { kind: "at", expiresAt } : { kind: "notInFuture" };
    }
    default: {
      const unknownChoice: never = choice;
      throw new Error(`Unknown API key expiry choice: ${JSON.stringify(unknownChoice)}`);
    }
  }
}

export const API_KEY_NAME_MAX_LENGTH = 100;

export type ApiKeyNameIssue = "empty" | "tooLong";

export function apiKeyNameIssue(name: string): ApiKeyNameIssue | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "empty";
  return trimmed.length > API_KEY_NAME_MAX_LENGTH ? "tooLong" : null;
}

export interface ApiKeyCreateForm {
  name: string;
  grants: Action[];
  walletAccess: ApiKeyWalletAccess;
  expiry: ApiKeyExpiryChoice;
  allowedIps: string;
}

export function createApiKeyCreateForm(offered: readonly Action[]): ApiKeyCreateForm {
  return {
    name: "",
    grants: accessPresetGrants("developer", offered),
    walletAccess: { kind: "unchosen" },
    expiry: { kind: "preset", days: 90 },
    allowedIps: "",
  };
}

export type ApiKeyCreateDraftResult =
  | { kind: "ready"; draft: ApiKeyAuthoringDraft }
  | { kind: "incomplete" };

function expiresAtField(expiry: ApiKeyExpiryResolution): string | null {
  switch (expiry.kind) {
    case "at":
      return expiry.expiresAt;
    case "never":
      return "";
    case "unset":
    case "invalid":
    case "notInFuture":
      return null;
    default: {
      const unknownExpiry: never = expiry;
      throw new Error(`Unknown API key expiry: ${JSON.stringify(unknownExpiry)}`);
    }
  }
}

export function apiKeyCreateDraft(form: ApiKeyCreateForm, nowMs: number): ApiKeyCreateDraftResult {
  const expiresAt = expiresAtField(resolveApiKeyExpiry(form.expiry, nowMs));
  const walletAccess = resolveWalletAccess(form.walletAccess);
  if (
    expiresAt === null ||
    walletAccess.kind === "incomplete" ||
    apiKeyNameIssue(form.name) !== null ||
    form.grants.length === 0 ||
    invalidAllowedIps(form.allowedIps).length > 0
  ) {
    return { kind: "incomplete" };
  }
  return {
    kind: "ready",
    draft: {
      name: form.name,
      expiresAt,
      walletScope: walletAccess.walletScope,
      selectedWalletIds: walletAccess.selectedWalletIds,
      grants: form.grants,
      allowedIps: form.allowedIps,
    },
  };
}

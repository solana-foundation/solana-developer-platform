import type { ProviderPolicyCheck } from "@sdp/types/custody";
import { z } from "zod";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { FireblocksApiError, fireblocksRequest } from "./http";

export type PolicyResult = Pick<ProviderPolicyCheck, "status" | "reason">;
const sourceSchema = z.union([
  z.tuple([z.literal("*")]),
  z.tuple([z.string(), z.string()]),
  z.tuple([z.string(), z.string(), z.string()]),
]);
const policySchema = z.object({
  policy: z.object({
    // Only the envelope is asserted here; the per-rule parsing is
    // transferRuleSchema's, which needs the rule's action terms intact.
    rules: z.array(z.object({ type: z.string() }).passthrough()),
  }),
});
/** The envelope of the provider's active-policy response, ready for the rule walk. */
export type FireblocksPolicyEnvelope = z.infer<typeof policySchema>;

/** The one place a raw provider body becomes a policy envelope; null keeps it unread. */
export function parseFireblocksPolicy(value: unknown): FireblocksPolicyEnvelope | null {
  const parsed = policySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
/** A rule's asset selector is the provider's asset id or `*`. */
const transferRuleSchema = z.object({
  asset: z.string(),
  src: z.unknown().optional(),
  dst: z.unknown().optional(),
  dstAddressType: z.string().optional(),
  action: z.string(),
  // Fireblocks keeps `type: TRANSFER` fixed and names the operation here instead;
  // absent is the legacy default (transfers between accounts).
  transactionType: z.string().optional(),
  authorizers: z.array(z.string()).optional(),
  authorizersCount: z.number().optional(),
  authorizationGroups: z.object({ groups: z.array(z.unknown()).optional() }).optional(),
  designatedSigner: z.string().optional(),
  designatedSigners: z
    .object({
      users: z.array(z.string()).optional(),
      groups: z.array(z.string()).optional(),
      // The legacy active-policy endpoint names signer groups here.
      usersGroups: z.array(z.string()).optional(),
    })
    .optional(),
});
type PolicyRule = z.infer<typeof transferRuleSchema>;

/**
 * The operations a Fireblocks policy governs for SDP's credential: transfers (direct
 * payments) and sign-only program calls (recurring payments, batches and Earn). SDP
 * never sends RAW requests; RAW is judged because a bare `ALLOW` would still let the
 * credential sign arbitrary data alone.
 */
export const FIREBLOCKS_POLICY_OPERATIONS = ["transfer", "raw", "program_call"] as const;
export type FireblocksPolicyOperation = (typeof FIREBLOCKS_POLICY_OPERATIONS)[number];

/** Each operation's own verdict; the wallet reports the worst of them. */
export type FireblocksOperationResults = Record<FireblocksPolicyOperation, PolicyResult>;

/**
 * Whether a parsed rule governs `operation`. A `transactionType` naming anything
 * else (contract calls, staking, …) puts the rule out of scope rather than in the
 * verdict; `*` governs every operation.
 */
function governs(rule: PolicyRule, operation: FireblocksPolicyOperation): boolean {
  const type = rule.transactionType;
  if (type === "*") return true;
  switch (operation) {
    case "transfer":
      return type === undefined || type === "TRANSFER";
    case "raw":
      return type === "RAW";
    case "program_call":
      return type === "PROGRAM_CALL";
    default: {
      const exhaustive: never = operation;
      throw new Error(`Unhandled Fireblocks policy operation: ${exhaustive}`);
    }
  }
}

/** Whether an `ALLOW` rule names who signs: a designated user or group. */
function hasDesignatedSigner(rule: PolicyRule): boolean {
  if (rule.designatedSigner?.trim()) return true;
  const signers = rule.designatedSigners;
  return (
    (signers?.users?.length ?? 0) > 0 ||
    (signers?.groups?.length ?? 0) > 0 ||
    (signers?.usersGroups?.length ?? 0) > 0
  );
}

/**
 * Whether a Transfer rule limits where funds may go: whitelisted addresses only, or
 * destination selectors that name specific accounts. Absent or wildcard destinations
 * limit nothing; destination selectors that cannot be read return `null`.
 */
function limitsDestinations(rule: PolicyRule): boolean | null {
  if (rule.dstAddressType === "WHITELISTED") return true;
  if (rule.dst === undefined) return false;
  const dst = z.object({ ids: z.array(sourceSchema) }).safeParse(rule.dst);
  if (!dst.success) return null;
  if (dst.data.ids.length === 0) return false;
  return dst.data.ids.every((selector) => selector.length > 1 && selector[0] !== "*");
}

/** Whether every source selector names one specific account rather than any vault. */
function namesSpecificSources(sources: string[][]): boolean {
  return sources.every((source) => source.length > 1 && source[0] !== "*");
}

/**
 * Whether a matching rule stops SDP's credential from acting without limits.
 * A `2-TIER` action requires approvers and `BLOCK` allows nothing. An `ALLOW` rule
 * needs no approval, so it counts only with the limits the policy read can show:
 * a designated signer, plus, for a transfer, limited destinations, or, for RAW and
 * program-call signing (whose payload the policy cannot inspect), a source that
 * names this vault rather than any vault. A bare `ALLOW` is ungated however its
 * approver fields are populated. Unrecognised terms return `null` and stay unknown.
 */
function ruleGate(
  rule: PolicyRule,
  operation: FireblocksPolicyOperation,
  sources: string[][]
): "gated" | "ungated" | null {
  if (rule.action === "2-TIER" || rule.action === "BLOCK") return "gated";
  if (rule.action !== "ALLOW") return null;
  if (!hasDesignatedSigner(rule)) return "ungated";
  if (operation !== "transfer") return namesSpecificSources(sources) ? "gated" : "ungated";
  const destinations = limitsDestinations(rule);
  if (destinations === null) return null;
  return destinations ? "gated" : "ungated";
}

/** Whether a rule's source tuples select the vault. Unreadable selectors stay unknown. */
function sourceMatchesVault(
  sources: string[][],
  vaultId: string
): { matches: boolean; interpretable: boolean } {
  let interpretable = true;
  for (const source of sources) {
    if (source.length === 1) return { matches: true, interpretable: true };
    const [id, type, subtype] = source;
    if (type !== "VAULT" && type !== "*") continue;
    if (subtype !== undefined && subtype !== "*") {
      interpretable = false;
      continue;
    }
    if (id === vaultId || id === "*") return { matches: true, interpretable: true };
  }
  return { matches: false, interpretable: interpretable };
}

/**
 * What a wallet's Transfer rules depend on, judged without the token catalogue.
 * Rules for other operations (RAW and program-call signing are judged on their own,
 * by {@link inspectFireblocksSigningPolicy}) do not enter this walk.
 * - `native`: every rule names `assets` (or `*`), another vault, or is plainly
 *   absent, so inspecting the native asset alone already decides the wallet.
 * - `outside`: a matching rule with a recognised action names an asset outside
 *   `assets`, so resolving a canonical token's asset id can still change the answer.
 * - `unknown`: a rule that might match the vault names an asset outside `assets`
 *   but cannot be read (unrecognised action or selector), so an absent reading is
 *   not proven and the wallet must not be reported as missing coverage.
 */
export type FireblocksRuleScope = "native" | "outside" | "unknown";

export function fireblocksRuleScope(
  policy: FireblocksPolicyEnvelope,
  vaultId: string,
  assets: string[]
): FireblocksRuleScope {
  const walk = walkTransferRules(policy, vaultId, assets);
  if (walk.outside) return "outside";
  return walk.unknownOutside ? "unknown" : "native";
}

/**
 * What one walk over the policy's Transfer rules judged. `gated` and `ungated`
 * are matching readable rules on the assets the walk was given; `unknown` covers
 * a rule that might match the vault but could not be read, and `unknownOutside`
 * the same for a rule naming an asset outside `assets`, which only the token
 * catalogue can name; `outside` is a matching readable rule the catalogue may name.
 */
type PolicyWalk = {
  unknown: boolean;
  unknownOutside: boolean;
  gated: boolean;
  ungated: boolean;
  outside: boolean;
};

function walkTransferRules(
  policy: FireblocksPolicyEnvelope,
  vaultId: string,
  assets: string[] | null
): PolicyWalk {
  const walk: PolicyWalk = {
    unknown: false,
    unknownOutside: false,
    gated: false,
    ungated: false,
    outside: false,
  };
  for (const rule of policy.policy.rules) {
    if (rule.type !== "TRANSFER") continue;
    const transfer = transferRuleSchema.safeParse(rule);
    if (!transfer.success) {
      walk.unknown = true;
      walk.unknownOutside = true;
      continue;
    }
    if (!governs(transfer.data, "transfer")) continue;
    const ours =
      assets === null || transfer.data.asset === "*" || assets.includes(transfer.data.asset);
    const src = z.object({ ids: z.array(sourceSchema) }).safeParse(transfer.data.src);
    if (!src.success) {
      if (ours) walk.unknown = true;
      else walk.unknownOutside = true;
      continue;
    }
    const source = sourceMatchesVault(src.data.ids, vaultId);
    if (!source.interpretable) {
      if (ours) walk.unknown = true;
      else walk.unknownOutside = true;
    }
    if (!source.matches) continue;
    const gate = ruleGate(transfer.data, "transfer", src.data.ids);
    if (gate === null) {
      if (ours) walk.unknown = true;
      else walk.unknownOutside = true;
      continue;
    }
    if (!ours) {
      walk.outside = true;
      continue;
    }
    if (gate === "gated") walk.gated = true;
    else walk.ungated = true;
  }
  return walk;
}

/** A walk's verdict: an ungated rule wins, then an unreadable one, then a gated one. */
function verdictOf(walk: Pick<PolicyWalk, "ungated" | "unknown" | "gated">): PolicyResult {
  // An ungated rule wins over any safer matching rule: the credential could act
  // without limits, so the operation reports missing coverage.
  if (walk.ungated) return { status: "missing", reason: "no_policy" };
  // A matching rule that could not be read keeps the coverage unread, however the
  // readable rules around it judge.
  if (walk.unknown) return { status: "unknown", reason: "unsupported_response" };
  if (walk.gated) return { status: "present", reason: "policy_detected" };
  return { status: "missing", reason: "no_policy" };
}

/**
 * A signing operation's verdict. Fireblocks blocks a RAW or program-call request no
 * rule matches, so an operation without a governing rule cannot be signed alone and
 * counts as covered; rules that do govern it are judged as for transfers.
 */
function signingVerdictOf(walk: Pick<PolicyWalk, "ungated" | "unknown">): PolicyResult {
  if (walk.ungated) return { status: "missing", reason: "no_policy" };
  if (walk.unknown) return { status: "unknown", reason: "unsupported_response" };
  return { status: "present", reason: "policy_detected" };
}

/** Whether a rule governs `operation` for the credential's Solana asset (or any asset). */
function governsSigning(
  rule: PolicyRule,
  operation: "raw" | "program_call",
  assets: string[]
): boolean {
  return governs(rule, operation) && (rule.asset === "*" || assets.includes(rule.asset));
}

/**
 * The RAW and program-call verdicts for one vault. Fireblocks scopes these rules by
 * the wallet's base asset, so only a rule naming `assets` (the credential's Solana
 * asset) or `*` governs SDP's requests; one that matches the vault then decides as
 * {@link ruleGate} says, and an operation no rule governs is blocked
 * ({@link signingVerdictOf}).
 */
export function inspectFireblocksSigningPolicy(
  policy: FireblocksPolicyEnvelope,
  vaultId: string,
  assets: string[]
): Pick<FireblocksOperationResults, "raw" | "program_call"> {
  const judge = (operation: "raw" | "program_call"): PolicyResult => {
    const walk = { unknown: false, ungated: false };
    for (const rule of policy.policy.rules) {
      if (rule.type !== "TRANSFER") continue;
      const parsed = transferRuleSchema.safeParse(rule);
      if (!parsed.success) {
        walk.unknown = true;
        continue;
      }
      if (!governsSigning(parsed.data, operation, assets)) continue;
      const src = z.object({ ids: z.array(sourceSchema) }).safeParse(parsed.data.src);
      if (!src.success) {
        walk.unknown = true;
        continue;
      }
      const source = sourceMatchesVault(src.data.ids, vaultId);
      if (!source.interpretable) walk.unknown = true;
      if (!source.matches) continue;
      const gate = ruleGate(parsed.data, operation, src.data.ids);
      if (gate === null) walk.unknown = true;
      else if (gate === "ungated") walk.ungated = true;
    }
    return signingVerdictOf(walk);
  };
  return { raw: judge("raw"), program_call: judge("program_call") };
}

/** The wallet's one observation: any missing operation wins, then unknown, then present. */
export function worstPolicyResult(results: PolicyResult[]): PolicyResult {
  return (
    results.find((result) => result.status === "missing") ??
    results.find((result) => result.status === "unknown") ?? {
      status: "present",
      reason: "policy_detected",
    }
  );
}

/**
 * The Transfer verdict for one vault. The legacy active-policy API returns every rule
 * in one read; this walk judges the rules that govern transfers ({@link governs}).
 * Source tuples are [id, type, subtype], not [type, id]. Unrecognised selectors stay
 * unknown. A matching rule proves coverage when it requires approval (`2-TIER`),
 * blocks, or is an `ALLOW` with a designated signer and limited destinations
 * ({@link ruleGate}). A null `assets` list judges every readable rule whatever asset
 * it names, keeping proven findings while refusing to report absence past an
 * unreadable rule. Presence says nothing about initiators, amounts or rule order.
 */
export function inspectFireblocksPolicy(
  policy: FireblocksPolicyEnvelope,
  vaultId: string,
  assets: string[] | null
): PolicyResult {
  return verdictOf(walkTransferRules(policy, vaultId, assets));
}

/**
 * Whether the walk for `assets` judged a rule that lets the credential move funds
 * without limits (a bare `ALLOW` on a named asset or a wildcard). That missing
 * reading is the one the token catalogue cannot revise: every other absence the
 * native-only judgement reports may still be overturned by a rule only the
 * catalogue can name.
 */
export function fireblocksUngatedRuleJudged(
  policy: FireblocksPolicyEnvelope,
  vaultId: string,
  assets: string[]
): boolean {
  return walkTransferRules(policy, vaultId, assets).ungated;
}

/** One read per credential in a check batch, shared across its vaults. Never writes policy. */
export async function readFireblocksPolicy(
  runtime: CustodyProvisioningRuntime,
  config: {
    apiKey: string;
    apiSecretPem: string;
  }
): Promise<{ value: FireblocksPolicyEnvelope } | { error: PolicyResult }> {
  try {
    const parsed = parseFireblocksPolicy(
      await fireblocksRequest<unknown>(runtime, {
        apiKey: config.apiKey,
        apiSecretPem: config.apiSecretPem,
        method: "GET",
        uri: "/v1/tap/active_policy",
      })
    );
    return parsed
      ? { value: parsed }
      : { error: { status: "unknown", reason: "unsupported_response" } };
  } catch (error) {
    return {
      error: {
        status: "unknown",
        reason:
          error instanceof FireblocksApiError && [401, 403].includes(error.status)
            ? "access_denied"
            : "provider_unavailable",
      },
    };
  }
}

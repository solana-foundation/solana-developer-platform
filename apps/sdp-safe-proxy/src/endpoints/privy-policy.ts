import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { isAddress } from "@solana/addresses";
import { z } from "zod";
import { readProviderJson } from "./approval";
import { token } from "./endpoint";

// No owner or delegated signer may turn the direct RPC into a different
// authorization path. An attached policy ID alone proves nothing about its rules.
const directWallet = z.object({
  id: token,
  chain_type: z.literal("solana"),
  owner_id: z.null(),
  additional_signers: z.array(z.unknown()).length(0),
  archived_at: z.null().optional(),
  policy_ids: z.array(token).length(1),
});
const condition = z.object({
  field_source: z.string(),
  field: z.string(),
  operator: z.string(),
  value: z.unknown(),
});
const policy = z.object({
  id: token,
  version: z.literal("1.0"),
  chain_type: z.literal("solana"),
  rules: z.array(
    z.object({
      method: z.string(),
      action: z.enum(["ALLOW", "DENY", "ALLOW_WITH_MFA"]),
      conditions: z.array(condition),
    })
  ),
});
type Condition = z.infer<typeof condition>;

function upperBound(c: Condition) {
  // A u64 maximum is effectively unrestricted. Never round an amount through a float.
  if (typeof c.value !== "string" || !/^[1-9][0-9]{0,19}$/.test(c.value)) return false;
  const max = BigInt(c.value);
  const limit = c.operator === "lt" ? max - 1n : max;
  return (
    (c.operator === "lte" || c.operator === "lt" || c.operator === "eq") &&
    limit > 0n &&
    limit < (1n << 64n) - 1n
  );
}

function capped(conditions: Condition[]) {
  const native = conditions.some(
    (c) =>
      c.field_source === "solana_system_program_instruction" &&
      c.field === "Transfer.lamports" &&
      upperBound(c)
  );
  if (native) return true;
  const spl = conditions.filter((c) => c.field_source === "solana_token_program_instruction");
  return (
    spl.some((c) => c.field === "TransferChecked.amount" && upperBound(c)) &&
    spl.some(
      (c) =>
        c.field === "TransferChecked.mint" &&
        c.operator === "eq" &&
        typeof c.value === "string" &&
        isAddress(c.value)
    )
  );
}

// Privy allows an instruction when any ALLOW matches. A second unrestricted
// rule would defeat a transfer limit. Only explicitly named helpers can stand alone.
const helpers = new Set<string>([
  MEMO_PROGRAM_ADDRESS,
  "ComputeBudget111111111111111111111111111111",
  // biome-ignore lint/security/noSecrets: public SPL Associated Token Account program address.
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
]);
function helperOnly(c: Condition) {
  if (c.field_source !== "solana_program_instruction" || c.field !== "programId") return false;
  if (c.operator === "eq") return typeof c.value === "string" && helpers.has(c.value);
  return (
    c.operator === "in" &&
    Array.isArray(c.value) &&
    c.value.length > 0 &&
    c.value.every((id: unknown) => typeof id === "string" && helpers.has(id))
  );
}

export async function privyDirectSigningAllowed(
  host: string,
  walletId: string,
  headers: Headers,
  signal: AbortSignal
) {
  const wallet = directWallet.safeParse(
    await readProviderJson(`https://${host}/v1/wallets/${walletId}`, headers, signal)
  );
  if (!wallet.success || wallet.data.id !== walletId) return false;
  const [id] = wallet.data.policy_ids;
  const result = policy.safeParse(
    await readProviderJson(`https://${host}/v1/policies/${id}`, headers, signal)
  );
  if (!result.success || result.data.id !== id) return false;
  let bounded = false;
  for (const rule of result.data.rules) {
    if (rule.action === "DENY") continue;
    if (rule.method === "*") return false;
    if (rule.method !== "signTransaction") continue;
    if (rule.action !== "ALLOW") return false;
    if (capped(rule.conditions)) bounded = true;
    else if (!rule.conditions.some(helperOnly)) return false;
  }
  return bounded;
}

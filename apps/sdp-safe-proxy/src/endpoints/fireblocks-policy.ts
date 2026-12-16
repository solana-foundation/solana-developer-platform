import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { authHeaders, type ProviderCredential } from "@/provider-auth";
import { readProviderJson } from "./approval";
import { digits } from "./endpoint";

const transaction = z.object({
  operation: z.enum(["TRANSFER", "PROGRAM_CALL"]),
  source: z.object({ type: z.literal("VAULT_ACCOUNT"), id: digits }),
  assetId: z.string().min(1),
  amount: z.string().optional(),
});
const principalIds = z.array(z.string().min(1));
const quorum = z.object({
  allowOperatorAsAuthorizer: z.literal(false),
  groups: z
    .array(
      z
        .object({
          users: principalIds.optional(),
          usersGroups: principalIds.optional(),
          th: z.number().int().positive().optional(),
        })
        .refine((g) => (g.users?.length ?? 0) + (g.usersGroups?.length ?? 0) > 0)
    )
    .min(1),
});
const sourceId = z.union([digits, z.literal("*")]);
const sourceKind = z.enum(["VAULT", "*"]);
const rule = z.looseObject({
  type: z.literal("TRANSFER"),
  transactionType: z.string().min(1).optional(),
  asset: z.string().min(1),
  src: z
    .object({
      ids: z
        .array(
          z.union([
            z.tuple([z.literal("*")]),
            z.tuple([sourceId, sourceKind]),
            z.tuple([sourceId, sourceKind, z.literal("*")]),
          ])
        )
        .min(1),
    })
    .passthrough(),
  action: z.enum(["ALLOW", "BLOCK", "2-TIER"]),
  amountCurrency: z.enum(["USD", "EUR", "NATIVE"]),
  amountScope: z.enum(["SINGLE_TX", "TIMEFRAME"]),
  amount: z.union([
    z
      .string()
      .max(202)
      .regex(/^\d+(?:\.\d+)?$/),
    z.number().nonnegative(),
  ]),
});
type Rule = z.infer<typeof rule>;
const active = z.object({
  policy: z.object({ rules: z.array(rule) }),
  validation: z.object({ checkResult: z.object({ errors: z.literal(0) }) }),
});

// Compare all selectors, including unrecognized fields. A narrower block cannot
// justify a broader allow. Signer metadata does not select a transaction.
function selectors({
  action,
  amount,
  designatedSigner,
  designatedSigners,
  externalDescriptor,
  ...scope
}: Rule) {
  return scope;
}

// Compare native asset amounts exactly, including decimal spellings accepted by
// the transfer endpoint. No price conversion, rounding or floating-point math.
function withinLimit(value: string, limit: string) {
  const parts = (decimal: string) => {
    const [whole, fraction = ""] = decimal.split(".");
    return { whole, fraction };
  };
  const requested = parts(value);
  const block = parts(limit);
  const scale = Math.max(requested.fraction.length, block.fraction.length);
  const units = ({ whole, fraction }: ReturnType<typeof parts>) =>
    BigInt(whole + fraction.padEnd(scale, "0"));
  return units(requested) <= units(block);
}

function hasTransferCap(block: Rule, allow: Rule, request: z.infer<typeof transaction>) {
  return (
    request.operation === "TRANSFER" &&
    request.amount !== undefined &&
    block.amountCurrency === "NATIVE" &&
    block.amountScope === "SINGLE_TX" &&
    block.asset === request.assetId &&
    typeof block.amount === "string" &&
    isDeepStrictEqual(selectors(block), selectors(allow)) &&
    withinLimit(request.amount, block.amount)
  );
}

function covered(rules: Rule[], request: z.infer<typeof transaction>) {
  let permitted = false;
  const blocks: Rule[] = [];
  for (const current of rules) {
    const op = current.transactionType ?? "TRANSFER";
    if (op !== "*" && op !== request.operation) continue;
    if (current.asset !== "*" && current.asset !== request.assetId) continue;
    if (!current.src.ids.some(([id]) => id === "*" || id === request.source.id)) continue;
    if (current.action === "BLOCK") {
      blocks.push(current);
      continue;
    }
    if (current.action === "2-TIER") {
      if (!quorum.safeParse(current.authorizationGroups).success) return false;
    } else {
      // TAP amounts are minimums, not ceilings. A provider-built transfer needs
      // a preceding higher-priority BLOCK above a finite amount on the same path.
      // PROGRAM_CALL has no meaningful transfer amount for its inner instructions.
      if (!blocks.some((block) => hasTransferCap(block, current, request))) return false;
    }
    permitted = true;
  }
  return permitted;
}

export async function fireblocksSubmissionAllowed(
  credential: ProviderCredential,
  host: string,
  body: string,
  signal: AbortSignal
) {
  const parsed = transaction.safeParse(JSON.parse(body));
  if (!parsed.success || credential.provider !== "fireblocks") return false;
  const path = "/v1/tap/active_policy";
  // Fireblocks JWTs bind both path and body. Do not reuse the transaction JWT.
  const headers = new Headers(await authHeaders(credential, path, ""));
  const result = active.safeParse(
    await readProviderJson(`https://${host}${path}`, headers, signal)
  );
  return result.success && covered(result.data.policy.rules, parsed.data);
}

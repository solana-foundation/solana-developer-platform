import { currentClusterScope } from "@sdp/rpc/scope";
import { PRIVY_ACTION_STATUSES, PRIVY_INTENT_STATUSES } from "@sdp/types/custody-proposals";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { isSignature } from "@solana/kit";
import { z } from "zod";
import { parseAnswer, type Transfer, UnattributedCallError } from "#/outcome";
import type { CustodyProviderDefinition, Send, TransferExpectation } from "#/provider";

// The v1 proposal format calls the provider account key vaultAccountId. Keep the
// Privy prefix so a binding can never match a numeric Fireblocks vault.
const accountSchema = z.strictObject({
  vaultAccountId: z.string().regex(/^privy_[A-Za-z0-9_-]+$/),
});
type Account = z.infer<typeof accountSchema>;
export const privyAccount = {
  schema: accountSchema,
  fromWallet(walletId: string) {
    const parsed = accountSchema.safeParse({ vaultAccountId: walletId });
    return parsed.success ? parsed.data : null;
  },
  matches: (a: Account, b: Account) => a.vaultAccountId === b.vaultAccountId,
};

const intentSchema = z.object({
  intent_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  intent_type: z.literal("TRANSFER"),
  resource_id: z.string(),
  status: z.enum(PRIVY_INTENT_STATUSES),
  request_details: z.object({
    method: z.literal("POST"),
    body: z.object({
      reference_id: z.string(),
      amount: z.string(),
      source: z.object({
        chain: z.string(),
        asset: z.string().optional(),
        asset_address: z.string().optional(),
      }),
      destination: z.object({
        address: z.string(),
        chain: z.string().nullish(),
        asset: z.string().nullish(),
      }),
    }),
  }),
});
type Intent = z.infer<typeof intentSchema>;
const actionSchema = z.object({
  actions: z
    .array(
      z.object({
        type: z.literal("transfer"),
        wallet_id: z.string(),
        reference_id: z.string(),
        source_chain: z.string(),
        source_asset: z.string().optional(),
        source_asset_address: z.string().optional(),
        destination_chain: z.string().nullish(),
        destination_asset: z.string().nullish(),
        source_amount: z.string().optional(),
        destination_amount: z.string().nullable(),
        destination_address: z.string(),
        status: z.enum(PRIVY_ACTION_STATUSES),
        steps: z
          .array(
            z.object({
              type: z.literal("svm_transaction"),
              caip2: z.string(),
              status: z.string(),
              transaction_signature: z.string().nullable(),
            })
          )
          .optional(),
      })
    )
    .max(1),
});

function network() {
  return currentClusterScope().cluster === "devnet"
    ? // biome-ignore lint/security/noSecrets: public Solana devnet CAIP-2 identifier
      { chain: "solana_devnet", caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }
    : // biome-ignore lint/security/noSecrets: public Solana mainnet CAIP-2 identifier
      { chain: "solana", caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
}

function mismatch(): never {
  throw new UnattributedCallError({ kind: "conflict", reason: "other_request" }, 200);
}
function unknown(): never {
  throw new UnattributedCallError({ kind: "unreadable_answer" }, 200);
}

type PrivyExpectation = TransferExpectation & { amount: string; destinationAddress: string };

function matchesAsset(expected: string, symbol: string | undefined, mint: string | undefined) {
  if (expected === "sol") return symbol === "sol" && mint === undefined;
  return mint === expected && (symbol === undefined || symbol === "usdc");
}

function checkIntent(intent: Intent, reference: string, expected: PrivyExpectation) {
  const { source, destination, reference_id, amount } = intent.request_details.body;
  if (
    intent.resource_id !== expected.wallet.walletId ||
    reference_id !== reference ||
    (expected.providerId && intent.intent_id !== expected.providerId) ||
    source.chain !== network().chain ||
    !matchesAsset(expected.assetId, source.asset, source.asset_address) ||
    destination.chain != null ||
    destination.asset != null ||
    destination.address !== expected.destinationAddress ||
    amount !== expected.amount
  )
    mismatch();
}

// A successful approval only starts the action. Only one confirmed Solana
// transfer with the original reference, wallet and asset can settle the payment.
async function readAction(
  send: Send,
  reference: string,
  expected: PrivyExpectation,
  providerId: string
): Promise<Transfer> {
  const result = parseAnswer(
    actionSchema,
    await send({
      method: "GET",
      path: `/actions?reference_id=${encodeURIComponent(reference)}&include=steps`,
    })
  );
  if (result.actions.length === 0) {
    // The intent executed. Privy has yet to publish the corresponding action.
    return { providerId, providerSubStatus: null, providerStatus: "executed", phase: "executing" };
  }
  const action = result.actions[0];
  const identity = { providerId, providerSubStatus: null, providerStatus: action.status };
  if (
    action.reference_id !== reference ||
    action.wallet_id !== expected.wallet.walletId ||
    action.source_chain !== network().chain ||
    !matchesAsset(expected.assetId, action.source_asset, action.source_asset_address) ||
    action.destination_address !== expected.destinationAddress ||
    (action.destination_chain != null && action.destination_chain !== action.source_chain) ||
    (action.destination_asset != null && action.destination_asset !== action.source_asset)
  )
    mismatch();
  // A pending action is already authorized. Keep the intent state visible until settlement.
  if (action.status === "pending")
    return {
      ...identity,
      providerStatus: "executed",
      providerSubStatus: action.status,
      phase: "executing",
    };
  if (action.status !== "succeeded") return { ...identity, phase: "failed", reason: "provider" };
  const step = action.steps?.[0];
  if (
    !action.source_amount ||
    !action.destination_amount ||
    !step ||
    action.steps?.length !== 1 ||
    step.caip2 !== network().caip2 ||
    step.status !== "confirmed" ||
    !step.transaction_signature ||
    !isSignature(step.transaction_signature)
  )
    return unknown();
  return {
    ...identity,
    phase: "completed",
    settlement: {
      signature: step.transaction_signature,
      amount: action.source_amount,
      requestedAmount: expected.amount,
      netAmount: action.destination_amount,
      destinationAddress: action.destination_address,
      networkFeeLamports: null,
    },
  };
}

function observation(intent: Intent): Transfer {
  const observation = {
    providerId: intent.intent_id,
    providerStatus: intent.status,
    providerSubStatus: null,
  };
  switch (intent.status) {
    case "pending":
      return { ...observation, phase: "pending" };
    case "processing":
    case "executed":
      return { ...observation, phase: "executing" };
    case "expired":
    case "dismissed":
    case "rejected":
      return { ...observation, phase: "cancelled" };
    case "failed":
      return { ...observation, phase: "failed", reason: "provider" };
    default: {
      const exhaustive: never = intent.status;
      throw new Error(`Unhandled intent status: ${exhaustive}`);
    }
  }
}

// A lost POST response is ambiguous. Search only transfer intents of the bound wallet.
// A missing reference is never evidence of non-acceptance and never triggers another POST.
async function findIntent(
  send: Send,
  reference: string,
  expected: TransferExpectation
): Promise<Intent> {
  if (expected.providerId)
    return parseAnswer(
      intentSchema,
      await send({ method: "GET", path: `/intents/${encodeURIComponent(expected.providerId)}` })
    );
  const query = new URLSearchParams({
    intent_type: "TRANSFER",
    resource_id: expected.wallet.walletId,
  });
  const seen = new Set<string>();
  const pageSchema = z.object({ data: z.array(z.unknown()), next_cursor: z.string().nullish() });
  const summary = z.object({
    request_details: z.object({ body: z.object({ reference_id: z.string() }) }),
  });
  while (true) {
    const response = await send({
      method: "GET",
      path: `/intents?${query}`,
    });
    const data = parseAnswer(pageSchema, response);
    const found = data.data.filter(
      (item) => summary.safeParse(item).data?.request_details.body.reference_id === reference
    );
    if (found.length > 1) mismatch();
    if (found.length === 1)
      return parseAnswer(intentSchema, { status: response.status, body: found[0] });
    const cursor = data.next_cursor;
    if (!cursor || seen.has(cursor)) return unknown();
    seen.add(cursor);
    query.set("cursor", cursor);
  }
}

export const privyTransfer: NonNullable<CustodyProviderDefinition["transfer"]> = {
  async asset(_send, { mint }) {
    if (mint === null) return { assetId: "sol", decimals: 9 };
    return mint === wellKnownMint("USDC", currentClusterScope().cluster)
      ? { assetId: mint, decimals: 6 }
      : null;
  },
  async destination() {
    return "pending";
  },
  async create(send, request) {
    const { wallet, externalId, assetId, amount, destinationAddress } = request;
    if (!wallet.privyOwnerId) mismatch();
    const intent = parseAnswer(
      intentSchema,
      await send({
        method: "POST",
        path: `/intents/wallets/${encodeURIComponent(wallet.walletId)}/transfer`,
        body: {
          reference_id: externalId,
          amount,
          source: {
            chain: network().chain,
            ...(assetId === "sol" ? { asset: "sol" } : { asset_address: assetId }),
          },
          destination: { address: destinationAddress },
          // Safe Proxy checks the live owner and strips this local binding before forwarding.
          sdp_owner_id: wallet.privyOwnerId,
          sdp_address: wallet.address,
        },
      })
    );
    checkIntent(intent, externalId, request);
    return observation(intent);
  },
  async read(send, ref, expected) {
    const { amount, destinationAddress } = expected;
    if (ref.by !== "external_id" || !amount || !destinationAddress) return mismatch();
    const terms = { ...expected, amount, destinationAddress };
    const intent = await findIntent(send, ref.id, terms);
    checkIntent(intent, ref.id, terms);
    return intent.status === "executed"
      ? readAction(send, ref.id, terms, intent.intent_id)
      : observation(intent);
  },
  async cancel(send, id) {
    const result = parseAnswer(
      z.object({
        intent_type: z.literal("TRANSFER"),
        intent_id: z.literal(id),
        status: z.enum(PRIVY_INTENT_STATUSES),
      }),
      await send({ method: "POST", path: `/intents/${encodeURIComponent(id)}/reject` })
    );
    return result.status === "rejected";
  },
};

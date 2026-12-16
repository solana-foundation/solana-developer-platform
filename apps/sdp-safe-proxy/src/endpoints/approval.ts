import { PRIVY_SOLANA_CAIP2, privyProgramCallSchema } from "@sdp/types/custody-proposals";
import { type SolanaCluster, wellKnownMint } from "@sdp/types/well-known-tokens";
import { getBase64Encoder } from "@solana/codecs";
import {
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  isTransactionWithinSizeLimit,
} from "@solana/transactions";
import { z } from "zod";
import { badGateway, forbidden } from "@/errors";
import { token } from "./endpoint";
import { rpcBody, transferBody } from "./privy";

const ownedWallet = z.object({
  id: z.string(),
  chain_type: z.literal("solana"),
  address: z.string(),
  owner_id: z.string().min(1),
  additional_signers: z.array(z.unknown()).length(0),
  archived_at: z.nullish(z.null()),
});
const transferIntent = z.object({ intent_type: z.literal("TRANSFER"), intent_id: z.string() });

// Never buffer an unbounded upstream response in the proxy.
export async function readApprovalJson(answer: Response): Promise<unknown> {
  if (!answer.body) throw badGateway();
  try {
    const reader = answer.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > 1024 * 1024) {
        await reader.cancel();
        throw badGateway();
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    throw badGateway();
  }
}

export async function readProviderJson(url: string, headers: Headers, signal: AbortSignal) {
  try {
    const answer = await fetch(url, { method: "GET", headers, signal, redirect: "error" });
    if (!answer.ok) {
      await answer.body?.cancel();
      throw badGateway();
    }
    return readApprovalJson(answer);
  } catch {
    throw badGateway();
  }
}

// The owner must be a current quorum of this app. Privy enforces membership and
// threshold. The operator chooses the reviewers in the Privy dashboard.
async function assertQuorum(id: string, host: string, headers: Headers, signal: AbortSignal) {
  const auth = new Headers(headers);
  auth.delete("privy-idempotency-key");
  const result = await readProviderJson(
    `https://${host}/v1/key_quorums/${encodeURIComponent(id)}`,
    auth,
    signal
  );
  if (
    !z
      .object({ id: z.literal(id), authorization_threshold: z.number().int().positive() })
      .safeParse(result).success
  )
    throw forbidden("body_not_allowed");
}

export async function assertWalletOwner(
  body: string,
  host: string,
  headers: Headers,
  signal: AbortSignal
) {
  let owner_id: string | undefined;
  try {
    owner_id = z.object({ owner_id: token.optional() }).parse(JSON.parse(body)).owner_id;
  } catch {
    throw forbidden("body_not_allowed");
  }
  if (owner_id) await assertQuorum(owner_id, host, headers, signal);
}

// The caller cannot turn a request for review into an immediate transfer. Privy owns
// authorization and receives only the exact same-chain payment terms.
export async function approvalBody(input: {
  kind: "TRANSFER" | "RPC";
  wallet: string;
  cluster: SolanaCluster;
  host: string;
  headers: Headers;
  body: string;
  signal: AbortSignal;
}) {
  const schema = input.kind === "RPC" ? rpcBody : transferBody;
  const { sdp_owner_id, sdp_address, ...terms } = schema.parse(JSON.parse(input.body));
  if ("params" in terms) {
    if (terms.caip2 !== PRIVY_SOLANA_CAIP2[input.cluster]) throw forbidden("body_not_allowed");
    try {
      const wire = getBase64Encoder().encode(terms.params.transaction);
      const tx = getTransactionDecoder().decode(wire);
      const signers = Object.entries(tx.signatures);
      if (
        !isTransactionWithinSizeLimit(tx) ||
        getBase64EncodedWireTransaction(tx) !== terms.params.transaction ||
        signers.length !== 1 ||
        signers[0][0] !== sdp_address ||
        signers[0][1] !== null
      )
        throw forbidden("body_not_allowed");
    } catch {
      throw forbidden("body_not_allowed");
    }
  } else {
    const { source } = terms;
    if (
      source.chain !== (input.cluster === "devnet" ? "solana_devnet" : "solana") ||
      ("asset_address" in source && source.asset_address !== wellKnownMint("USDC", input.cluster))
    )
      throw forbidden("body_not_allowed");
  }
  const live = ownedWallet.safeParse(
    await readProviderJson(
      `https://${input.host}/v1/wallets/${input.wallet}`,
      input.headers,
      input.signal
    )
  );
  if (
    !live.success ||
    live.data.id !== input.wallet ||
    live.data.address !== sdp_address ||
    live.data.owner_id !== sdp_owner_id
  )
    throw forbidden("body_not_allowed");
  await assertQuorum(sdp_owner_id, input.host, input.headers, input.signal);
  return JSON.stringify(terms);
}

export function assertTransferIntent(body: unknown, id: string) {
  const result = transferIntent.safeParse(body);
  if (!result.success || result.data.intent_id !== id) throw forbidden("body_not_allowed");
}

export function assertApprovalIntent(body: unknown, id: string, cluster: SolanaCluster) {
  const rpc = z
    .object({
      intent_type: z.literal("RPC"),
      intent_id: z.literal(id),
      request_details: z.object({ method: z.literal("POST"), body: privyProgramCallSchema }),
    })
    .safeParse(body);
  if (rpc.success && rpc.data.request_details.body.caip2 === PRIVY_SOLANA_CAIP2[cluster]) return;
  assertTransferIntent(body, id);
}

export async function assertRejectableIntent(
  host: string,
  id: string,
  headers: Headers,
  signal: AbortSignal,
  cluster: SolanaCluster
) {
  const current = await readProviderJson(`https://${host}/v1/intents/${id}`, headers, signal);
  assertApprovalIntent(current, id, cluster);
  if (!z.object({ status: z.literal("pending") }).safeParse(current).success)
    throw forbidden("body_not_allowed");
}

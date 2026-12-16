import { currentClusterScope } from "@sdp/rpc/scope";
import { PRIVY_SOLANA_CAIP2, privyProgramCallSchema } from "@sdp/types/custody-proposals";
import {
  getBase64EncodedWireTransaction,
  isSignature,
  isTransactionMessageWithDurableNonceLifetime,
} from "@solana/kit";
import { z } from "zod";
import { type AsyncTransaction, parseAnswer, UnattributedCallError } from "#/outcome";
import type { CustodyProviderDefinition } from "#/provider";
import { findIntent, intentIdentity, mismatch, rejectIntent } from "./intents";

const intentSchema = intentIdentity.extend({
  intent_type: z.literal("RPC"),
  request_details: z.object({ method: z.literal("POST"), body: privyProgramCallSchema }),
  action_result: z.unknown().optional(),
});
const executed = z.object({
  status_code: z.number().int().min(200).max(299),
  response_body: z.object({
    method: z.literal("signAndSendTransaction"),
    data: z.object({
      caip2: z.string(),
      hash: z.string().refine(isSignature),
      reference_id: z.string().nullish(),
    }),
  }),
});

function observe(
  intent: z.infer<typeof intentSchema>,
  walletId: string,
  reference: string,
  wire: string,
  id?: string | null
): AsyncTransaction {
  const body = intent.request_details.body;
  if (
    intent.resource_id !== walletId ||
    (id != null && intent.intent_id !== id) ||
    body.caip2 !== PRIVY_SOLANA_CAIP2[currentClusterScope().cluster] ||
    body.reference_id !== reference ||
    body.params.transaction !== wire
  )
    mismatch();
  const identity = {
    providerId: intent.intent_id,
    providerStatus: intent.status,
    providerSubStatus: null,
  };
  switch (intent.status) {
    case "pending":
      return { ...identity, phase: "pending" };
    case "processing":
      return { ...identity, phase: "executing" };
    case "expired":
    case "dismissed":
    case "rejected":
      return { ...identity, phase: "cancelled" };
    case "failed":
      return { ...identity, phase: "failed", reason: "provider" };
    case "executed": {
      const result = executed.safeParse(intent.action_result);
      if (!result.success) throw new UnattributedCallError({ kind: "unreadable_answer" }, 200);
      const data = result.data.response_body.data;
      if (
        data.caip2 !== body.caip2 ||
        (data.reference_id != null && data.reference_id !== reference)
      )
        mismatch();
      // A broadcast signature starts chain verification. It does not settle the operation.
      return { ...identity, phase: "completed", signature: data.hash };
    }
    default: {
      const unknownStatus: never = intent.status;
      throw new Error(`Unhandled Privy intent status ${unknownStatus}`);
    }
  }
}

export const privyProgramCall: NonNullable<CustodyProviderDefinition["asyncTransaction"]> = {
  additionalTransactionBytes: 0,
  async create(send, { wallet, externalId, transaction }) {
    if (
      !wallet.privyOwnerId ||
      Object.keys(transaction.signatures).length !== 1 ||
      transaction.signatures[wallet.address] !== null
    )
      throw new UnattributedCallError({ kind: "rejected" }, null);
    const wire = getBase64EncodedWireTransaction(transaction);
    const body = privyProgramCallSchema.parse({
      reference_id: externalId,
      method: "signAndSendTransaction",
      caip2: PRIVY_SOLANA_CAIP2[currentClusterScope().cluster],
      params: { encoding: "base64", transaction: wire },
    });
    const intent = parseAnswer(
      intentSchema,
      await send({
        method: "POST",
        path: `/intents/wallets/${encodeURIComponent(wallet.walletId)}/rpc`,
        body: { ...body, sdp_owner_id: wallet.privyOwnerId, sdp_address: wallet.address },
      })
    );
    return observe(intent, wallet.walletId, externalId, wire);
  },
  async read(send, ref, wallet) {
    if (ref.by !== "external_id" || !ref.unsignedTransaction || !wallet.privyOwnerId) mismatch();
    const intent = await findIntent(
      send,
      intentSchema,
      "RPC",
      wallet.walletId,
      ref.id,
      ref.providerId
    );
    return (
      intent && observe(intent, wallet.walletId, ref.id, ref.unsignedTransaction, ref.providerId)
    );
  },
  cancel: (send, id) => rejectIntent(send, id, "RPC"),
  verifyExecution(requested, executed) {
    // Privy can refresh the recent blockhash. No instructions (including fees), signers
    // or accounts may be added, reordered or changed.
    function describe(ix: (typeof requested.instructions)[number], roles: boolean) {
      return JSON.stringify([
        ix.programAddress,
        ix.accounts?.slice().map((a) => (roles ? [a.address, a.role] : a.address)),
        ix.data && Array.from(ix.data),
      ]);
    }
    const original = requested.instructions.slice();
    const landed = executed.instructions.slice();
    if (
      requested.feePayer.address !== executed.feePayer.address ||
      isTransactionMessageWithDurableNonceLifetime(requested) ||
      isTransactionMessageWithDurableNonceLifetime(executed) ||
      original.length !== landed.length ||
      original.some((ix, i) => describe(ix, true) !== describe(landed[i], true))
    ) {
      // A role change still overlaps for operator review, never for automatic settlement.
      const identities = new Set(landed.map((ix) => describe(ix, false)));
      return {
        kind: "instruction_mismatch",
        hasRequestedInstruction: original.some((ix) => identities.has(describe(ix, false))),
      };
    }
    return { kind: "matched" };
  },
};

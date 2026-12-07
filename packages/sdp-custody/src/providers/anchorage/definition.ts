import { anchorageWithdrawalIntentSchema } from "@sdp/types/anchorage";
import { type Address, address } from "@solana/kit";
import { z } from "zod";
import { ProviderCallError, parseAnswer } from "#/outcome";
import type { CustodyProviderDefinition } from "#/provider";
import {
  anchorageCreatedSchema,
  anchoragePages,
  anchorageTransactionSchema,
  anchorageTransfer,
  readAnchorageWallet,
  rejectAnchorageTransaction,
  verifyAnchorageDestination,
  verifyAnchorageTransferIntent,
} from "./api";

/** Anchorage Custody withdrawals: provider-built, quorum-approved and provider-broadcast. */
export const anchorageProvider = {
  id: "anchorage",
  walletIdPrefix: "anchorage_",
  async getWallet(send, walletId): Promise<{ address: Address }> {
    return { address: address((await readAnchorageWallet(send, walletId)).depositAddress.address) };
  },
  // Anchorage Custody does not publish an arbitrary Solana sign-only endpoint.
  transfer: {
    async create(send, request) {
      const options = anchorageWithdrawalIntentSchema.parse(request.anchorage);
      if (
        options.amount !== request.amount ||
        options.destinationAddress !== request.destinationAddress
      )
        throw new ProviderCallError("rejected", null);
      await verifyAnchorageDestination(
        send,
        options.trustedDestinationId,
        request.assetId,
        request.destinationAddress
      );
      const created = parseAnswer(
        anchorageCreatedSchema,
        await send({
          method: "POST",
          path: "/v2/transactions/withdrawal",
          body: {
            source: { type: "WALLET", id: request.wallet.walletId },
            destination: { type: "TRUSTED_DESTINATION", id: options.trustedDestinationId },
            assetType: request.assetId,
            amount: request.amount,
            idempotentId: request.externalId,
            // Fixed correlation marker. The API does not return idempotentId in transaction reads.
            description: `SDP ${request.externalId}`,
            withdrawalAmlQuestionnaire: {
              purpose: options.purpose,
              originatorType: "MY_ORGANIZATION",
              useTrustedDestinationAml: true,
            },
          },
        })
      ).data;
      return {
        phase: "pending",
        providerId: created.withdrawalId,
        providerStatus: "INITIATING",
        providerSubStatus: null,
      };
    },
    async read(send, ref, { wallet, assetId, anchorage }) {
      let body: unknown;
      if (ref.by === "provider_id") {
        const response = await send({
          method: "GET",
          path: `/v2/transactions/${encodeURIComponent(ref.id)}`,
        });
        if (response.status === 404) throw new ProviderCallError("no_answer", 404);
        body = parseAnswer(z.object({ data: z.unknown() }), response).data;
      } else {
        const rows = await anchoragePages(
          send,
          `/v2/transactions?walletId=${encodeURIComponent(wallet.walletId)}&types=WITHDRAW&limit=100`
        );
        const marker = z.object({ description: z.string() });
        const matches = rows.filter((row) => marker.parse(row).description === `SDP ${ref.id}`);
        // The description is not a documented permanent lookup key. A missing match NEVER
        // proves nonacceptance and cannot age into never_accepted or allow a second POST.
        if (matches.length !== 1)
          throw new ProviderCallError(matches.length > 1 ? "conflict" : "no_answer", null);
        body = matches[0];
      }
      const row = parseAnswer(anchorageTransactionSchema, { status: 200, body });
      if (
        row.walletId !== wallet.walletId ||
        row.assetType !== assetId ||
        row.amount.assetType !== assetId ||
        (ref.by === "provider_id" && row.id !== ref.id)
      )
        throw new ProviderCallError("conflict", 200);
      verifyAnchorageTransferIntent(row, anchorageWithdrawalIntentSchema.parse(anchorage));
      return anchorageTransfer(row);
    },
    cancel: rejectAnchorageTransaction,
  },
} as const satisfies CustodyProviderDefinition;

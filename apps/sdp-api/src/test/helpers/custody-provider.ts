import type { ProviderRequest, ProviderResponse } from "@sdp/custody/provider";
import { expect, onTestFinished, vi } from "vitest";
import { z } from "zod";
import * as custodySender from "@/services/custody/signing/custody-sender";

/** One request the API sent a custody provider, with the provider and credential it named. */
export interface SentCustodyRequest {
  access: Parameters<typeof custodySender.createCustodySender>[1];
  request: ProviderRequest;
}

/** The provider's answer to one request. Throwing stands for a request that got no answer. */
export type CustodyProviderAnswer = (
  sent: SentCustodyRequest
) => ProviderResponse | Promise<ProviderResponse>;

/**
 * Stand in, for the rest of the test, for the provider behind every custody sender the API builds.
 * Each request is recorded and answered by the next of `answers`, in order. A request past them is
 * refused and fails the test when it finishes, so a stub with no answers proves nothing reached a
 * provider.
 * @param answers - The provider's answers, one per request.
 * @returns Every request sent, in order.
 */
export function stubCustodyProvider(...answers: CustodyProviderAnswer[]): SentCustodyRequest[] {
  const sent: SentCustodyRequest[] = [];
  const unanswered: string[] = [];
  const senders = vi
    .spyOn(custodySender, "createCustodySender")
    .mockImplementation(async (_env, access) => async (request) => {
      const entry = { access, request };
      sent.push(entry);
      const answer = answers.shift();
      if (answer === undefined) {
        unanswered.push(`${request.method} ${request.path}`);
        throw new Error(`unexpected custody provider request: ${request.method} ${request.path}`);
      }
      return answer(entry);
    });
  onTestFinished(() => {
    senders.mockRestore();
    expect(unanswered, "custody provider requests with no queued answer").toEqual([]);
  });
  return sent;
}

const privyCreateBodySchema = z.object({
  chain_type: z.literal("solana"),
  external_id: z.string().optional(),
});

/** Privy's answer to a wallet create: the Solana wallet, under the external id the create named. */
export function privyWalletCreated(wallet: { id: string; address: string }): CustodyProviderAnswer {
  return ({ request }) => {
    const { external_id } = privyCreateBodySchema.parse(request.body);
    return {
      status: 200,
      body: { id: wallet.id, address: wallet.address, chain_type: "solana", external_id },
    };
  };
}

/** A provider answer with only an HTTP status, as a refusal or a fault carries. */
export function providerStatus(status: number): CustodyProviderAnswer {
  return () => ({ status, body: { error: "provider error" } });
}

/** Fireblocks' answers to one vault wallet create: the vault, its asset, then its first address. */
export function fireblocksVaultCreated(vault: {
  id: string;
  address: string;
}): CustodyProviderAnswer[] {
  return [
    () => ({ status: 200, body: { id: vault.id } }),
    () => ({ status: 200, body: {} }),
    () => ({ status: 200, body: { addresses: [{ address: vault.address }] } }),
  ];
}

import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
} from "@solana/kit";
import { aroundEach, assert, describe, expect, it } from "vitest";
import { createCustodyClient } from "#/client";
import { ProviderCallError } from "#/outcome";
import type { ProposalRef, ProviderResponse, SignRequest } from "#/provider";
import { fireblocksProvider } from "#/providers/fireblocks/definition";
import { inClusterScope } from "#/test/cluster-scope";
import { recordingSender } from "#/test/recording-sender";

const walletKeys = await generateKeyPair();
const walletAddress = await getAddressFromPublicKey(walletKeys.publicKey);
const transaction = compileTransaction(
  pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(walletAddress, message),
    (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n },
        message
      )
  )
);
const walletSignature = await signBytes(walletKeys.privateKey, transaction.messageBytes);
const SIGNED: SignRequest = {
  wallet: { walletId: "fb_vault-7", address: walletAddress },
  transaction,
};
/** Fireblocks' answer for the sign-only request SDP created as sdp-proposal-1 on vault-7, signed. */
const SIGNED_READ = {
  id: "tx-1",
  status: "SIGNED",
  externalTxId: "sdp-proposal-1",
  operation: "PROGRAM_CALL",
  assetId: "SOL_TEST",
  source: { type: "VAULT_ACCOUNT", id: "vault-7" },
  signedMessages: [{ signature: { fullSig: Buffer.from(walletSignature).toString("hex") } }],
};

function fireblocksAnswering(response: ProviderResponse) {
  const { sent, sender } = recordingSender(async () => response);
  const client = createCustodyClient(fireblocksProvider, sender, {
    admit: async () => {},
    onCall: () => {},
  });
  const { proposal } = client;
  assert.isDefined(proposal);
  return { sent, client, proposal };
}

describe("fireblocksProvider on each cluster", () => {
  it.each<[SolanaCluster, string]>([
    ["devnet", "SOL_TEST"],
    ["mainnet-beta", "SOL"],
  ])("creates a sign-only program call from the vault in %s's %s", async (cluster, assetId) => {
    const { sent, proposal } = fireblocksAnswering({
      status: 200,
      body: { id: "tx-1", status: "SUBMITTED" },
    });

    await expect(
      inClusterScope(cluster, () => proposal.create({ ...SIGNED, externalId: "sdp-proposal-1" }))
    ).resolves.toEqual({ phase: "pending", providerId: "tx-1", providerStatus: "SUBMITTED" });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/v1/transactions",
        body: {
          operation: "PROGRAM_CALL",
          externalTxId: "sdp-proposal-1",
          assetId,
          source: { type: "VAULT_ACCOUNT", id: "vault-7" },
          extraParameters: {
            programCallData: getBase64EncodedWireTransaction(transaction),
            signOnly: true,
            useDurableNonce: false,
          },
        },
        idempotencyKey: "sdp-proposal-1",
      },
    ]);
  });
});

describe("fireblocksProvider", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it.each<[ProposalRef, string]>([
    [{ by: "provider_id", id: "tx-1" }, "/v1/transactions/tx-1"],
    [{ by: "external_id", id: "sdp-proposal-1" }, "/v1/transactions/external_tx_id/sdp-proposal-1"],
  ])("reads a signed proposal by %j", async (ref, path) => {
    const { sent, proposal } = fireblocksAnswering({ status: 200, body: SIGNED_READ });

    await expect(proposal.read(ref, SIGNED)).resolves.toEqual({
      phase: "signed",
      providerId: "tx-1",
      providerStatus: "SIGNED",
      signature: walletSignature,
    });
    expect(sent).toEqual([{ method: "GET", path }]);
  });

  it("reads a proposal Fireblocks does not hold as none", async () => {
    const { proposal } = fireblocksAnswering({ status: 404, body: { code: 1404 } });

    await expect(proposal.read({ by: "external_id", id: "sdp-proposal-1" }, SIGNED)).resolves.toBe(
      null
    );
  });

  it.each<[string, ProposalRef, Record<string, unknown>]>([
    [
      "another vault",
      { by: "provider_id", id: "tx-1" },
      { source: { type: "VAULT_ACCOUNT", id: "vault-8" } },
    ],
    ["no source", { by: "provider_id", id: "tx-1" }, { source: null }],
    ["another asset", { by: "provider_id", id: "tx-1" }, { assetId: "SOL" }],
    ["another operation", { by: "provider_id", id: "tx-1" }, { operation: "TRANSFER" }],
    ["another provider id", { by: "provider_id", id: "tx-1" }, { id: "tx-2" }],
    [
      "another external id",
      { by: "external_id", id: "sdp-proposal-1" },
      { externalTxId: "sdp-proposal-2" },
    ],
  ])("refuses a signed answer about %s as a conflict", async (_case, ref, patch) => {
    const { proposal } = fireblocksAnswering({ status: 200, body: { ...SIGNED_READ, ...patch } });

    const reading = proposal.read(ref, SIGNED);

    await expect(reading).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reading).rejects.toMatchObject({ kind: "conflict" });
  });

  it.each([true, false])("returns Fireblocks' cancellation answer %j", async (success) => {
    const { sent, proposal } = fireblocksAnswering({ status: 200, body: { success } });

    await expect(proposal.cancel("tx-1")).resolves.toBe(success);
    expect(sent).toEqual([{ method: "POST", path: "/v1/transactions/tx-1/cancel" }]);
  });

  it("returns no verdict on a created proposal whose transaction id is malformed", async () => {
    const { proposal } = fireblocksAnswering({
      status: 200,
      body: { id: "tx 1", status: "SUBMITTED" },
    });

    const creating = proposal.create({ ...SIGNED, externalId: "sdp-proposal-1" });

    await expect(creating).rejects.toBeInstanceOf(ProviderCallError);
    await expect(creating).rejects.toMatchObject({ kind: "unreadable_answer" });
  });

  it("reads the vault's Solana address as the wallet's", async () => {
    const { address } = await generateKeyPairSigner();
    const { sent, client } = fireblocksAnswering({
      status: 200,
      body: { addresses: [{ address }] },
    });

    await expect(client.getWallet("fb_vault-7")).resolves.toEqual({ address });
    expect(sent).toEqual([
      { method: "GET", path: "/v1/vault/accounts/vault-7/SOL_TEST/addresses_paginated" },
    ]);
  });

  it.each([
    ["no address", 0],
    ["two addresses", 2],
  ])("refuses a vault answer naming %s as unreadable", async (_case, count) => {
    const vault = await Promise.all(Array.from({ length: count }, () => generateKeyPairSigner()));
    const { client } = fireblocksAnswering({
      status: 200,
      body: { addresses: vault.map(({ address }) => ({ address })) },
    });

    const reading = client.getWallet("fb_vault-7");

    await expect(reading).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reading).rejects.toMatchObject({ kind: "unreadable_answer" });
  });
});

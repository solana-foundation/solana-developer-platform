import type { FireblocksAddressStatus } from "@sdp/types/fireblocks";
import { SOL_MINT, type SolanaCluster, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  address,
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
import { createCustodyClient, custodyAccountOf } from "#/client";
import { ProviderCallError } from "#/outcome";
import type {
  CreateTransferRequest,
  DestinationState,
  ProposalRef,
  ProviderResponse,
  Send,
  Sender,
  SignRequest,
  TransferExpectation,
} from "#/provider";
import { FIREBLOCKS_LIST_MAX_RESPONSE_BYTES } from "#/providers/fireblocks/api";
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

const { address: recipient } = await generateKeyPairSigner();
const TRANSFER: CreateTransferRequest = {
  externalId: "sdp-transfer-1",
  wallet: { walletId: "fb_vault-7", address: walletAddress },
  assetId: "USDC_SOL_TEST",
  destinationAddress: recipient,
  amount: "12.5",
  note: "Payment pay_1",
};
const TRANSFER_EXPECTED: TransferExpectation = {
  wallet: TRANSFER.wallet,
  assetId: "USDC_SOL_TEST",
};
/** Fireblocks' answer for the transfer SDP created as sdp-transfer-1 from vault-7, awaiting approval. */
const TRANSFER_READ = {
  id: "tx-1",
  status: "PENDING_AUTHORIZATION",
  externalTxId: "sdp-transfer-1",
  operation: "TRANSFER",
  assetId: "USDC_SOL_TEST",
  source: { type: "VAULT_ACCOUNT", id: "vault-7" },
};
const BY_TRANSFER_ID: ProposalRef = { by: "external_id", id: "sdp-transfer-1" };

const USDC = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
/** Fireblocks' catalogue entry for devnet USDC. */
const USDC_ASSET = {
  id: "USDC_SOL_TEST",
  type: "SOL_ASSET",
  nativeAsset: "SOL_TEST",
  issuerAddress: USDC,
  decimals: 6,
};

interface AddressBookEntry {
  id: string;
  address: string;
  status: FireblocksAddressStatus;
  activationTime?: string;
}
const PAYEE = { id: "USDC_SOL_TEST", address: recipient };
const { address: otherAddress } = await generateKeyPairSigner();

function fireblocksAnswering(response: ProviderResponse) {
  return fireblocksSending(async () => response);
}

/** Each address book holding one wallet with these entries. */
function addressBooks(external: AddressBookEntry[], internal: AddressBookEntry[]) {
  return fireblocksSending(async ({ path }) => ({
    status: 200,
    body: [
      {
        id: "wallet-1",
        name: "Payee",
        assets: path === "/v1/external_wallets" ? external : internal,
      },
    ],
  }));
}

function fireblocksSending(answer: Sender) {
  const { sent, sender } = recordingSender(answer);
  const client = createCustodyClient("fireblocks", sender, {
    admit: async () => {},
    onCall: () => {},
  });
  const { proposal, transfer } = client;
  assert.isDefined(proposal);
  assert.isDefined(transfer);
  return { sent, client, proposal, transfer };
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

  it.each<[SolanaCluster, string]>([
    ["devnet", "SOL_TEST"],
    ["mainnet-beta", "SOL"],
  ])("answers %s's native token as %s with 9 decimals without asking", async (cluster, assetId) => {
    const { sent, transfer } = fireblocksAnswering({ status: 500, body: null });

    await expect(inClusterScope(cluster, () => transfer.asset({ mint: null }))).resolves.toEqual({
      assetId,
      decimals: 9,
    });
    expect(sent).toEqual([]);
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

  it("reads a signed request's status without handing over its signature", async () => {
    const { sent, proposal } = fireblocksAnswering({ status: 200, body: SIGNED_READ });

    await expect(
      proposal.status({ by: "provider_id", id: "tx-1" }, SIGNED.wallet)
    ).resolves.toStrictEqual({ providerId: "tx-1", phase: "signed", providerStatus: "SIGNED" });
    expect(sent).toEqual([{ method: "GET", path: "/v1/transactions/tx-1" }]);
  });

  it("reads the status of a proposal Fireblocks does not hold as none", async () => {
    const { proposal } = fireblocksAnswering({ status: 404, body: { code: 1404 } });

    await expect(
      proposal.status({ by: "external_id", id: "sdp-proposal-1" }, SIGNED.wallet)
    ).resolves.toBe(null);
  });

  it.each<[string, Record<string, unknown>]>([
    ["about another request", { operation: "TRANSFER" }],
    ["for a request Fireblocks is broadcasting", { status: "BROADCASTING" }],
  ])("refuses a status answer %s as a conflict", async (_case, patch) => {
    const { proposal } = fireblocksAnswering({ status: 200, body: { ...SIGNED_READ, ...patch } });

    const reading = proposal.status({ by: "provider_id", id: "tx-1" }, SIGNED.wallet);

    await expect(reading).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reading).rejects.toMatchObject({ kind: "conflict" });
  });

  it("creates a transfer from the vault to a one-time address under SDP's id", async () => {
    const { sent, transfer } = fireblocksAnswering({
      status: 200,
      body: { id: "tx-1", status: "SUBMITTED" },
    });

    await expect(transfer.create(TRANSFER)).resolves.toEqual({
      phase: "pending",
      providerId: "tx-1",
      providerStatus: "SUBMITTED",
      providerSubStatus: null,
    });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/v1/transactions",
        body: {
          operation: "TRANSFER",
          externalTxId: "sdp-transfer-1",
          assetId: "USDC_SOL_TEST",
          source: { type: "VAULT_ACCOUNT", id: "vault-7" },
          destination: { type: "ONE_TIME_ADDRESS", oneTimeAddress: { address: recipient } },
          amount: "12.5",
          treatAsGrossAmount: false,
          note: "Payment pay_1",
        },
        idempotencyKey: "sdp-transfer-1",
      },
    ]);
  });

  it("reads a transfer by SDP's id", async () => {
    const { sent, transfer } = fireblocksAnswering({ status: 200, body: TRANSFER_READ });

    await expect(transfer.read(BY_TRANSFER_ID, TRANSFER_EXPECTED)).resolves.toEqual({
      phase: "pending",
      providerId: "tx-1",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    expect(sent).toEqual([
      { method: "GET", path: "/v1/transactions/external_tx_id/sdp-transfer-1" },
    ]);
  });

  it("reads a transfer Fireblocks does not hold as none", async () => {
    const { transfer } = fireblocksAnswering({ status: 404, body: { code: 1404 } });

    await expect(transfer.read(BY_TRANSFER_ID, TRANSFER_EXPECTED)).resolves.toBe(null);
  });

  it.each<[string, Record<string, unknown>]>([
    ["another vault", { source: { type: "VAULT_ACCOUNT", id: "vault-8" } }],
    ["no source", { source: null }],
    ["another asset", { assetId: "SOL_TEST" }],
    ["another operation", { operation: "PROGRAM_CALL" }],
    ["another external id", { externalTxId: "sdp-transfer-2" }],
  ])("refuses a transfer answer about %s as a conflict", async (_case, patch) => {
    const { transfer } = fireblocksAnswering({ status: 200, body: { ...TRANSFER_READ, ...patch } });

    const reading = transfer.read(BY_TRANSFER_ID, TRANSFER_EXPECTED);

    await expect(reading).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reading).rejects.toMatchObject({ kind: "conflict" });
  });

  it.each<Record<string, unknown>>([
    { source: [] },
    { amountInfo: { netAmount: "-1" } },
    { feeInfo: { networkFee: 1 } },
    { status: "untrusted status" },
  ])("returns no verdict on a transfer answer with malformed detail %j", async (patch) => {
    const { transfer } = fireblocksAnswering({ status: 200, body: { ...TRANSFER_READ, ...patch } });

    const reading = transfer.read(BY_TRANSFER_ID, TRANSFER_EXPECTED);

    await expect(reading).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reading).rejects.toMatchObject({ kind: "unreadable_answer" });
  });

  it("asks Fireblocks to cancel a transfer by its encoded id and returns its answer", async () => {
    const { sent, transfer } = fireblocksAnswering({
      status: 200,
      body: { success: false, status: "CANCELLING" },
    });

    await expect(transfer.cancel("tx/1?part")).resolves.toBe(false);
    expect(sent).toEqual([{ method: "POST", path: "/v1/transactions/tx%2F1%3Fpart/cancel" }]);
  });

  it.each<[string, Record<string, unknown> | null]>([
    ["no acknowledgment", {}],
    ["a text acknowledgment", { success: "true" }],
    ["no body", null],
  ])("returns no verdict on a cancellation answer with %s", async (_case, body) => {
    const { transfer } = fireblocksAnswering({ status: 200, body });

    const cancelling = transfer.cancel("tx-1");

    await expect(cancelling).rejects.toBeInstanceOf(ProviderCallError);
    await expect(cancelling).rejects.toMatchObject({ kind: "unreadable_answer" });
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

  it("answers a mint with the one Solana asset on this cluster issued under it", async () => {
    const { sent, transfer } = fireblocksAnswering({
      status: 200,
      body: [
        { ...USDC_ASSET, id: "USDC_SOL", nativeAsset: "SOL" },
        { ...USDC_ASSET, id: "USDC_ERC20", type: "ERC20" },
        { id: "BTC", type: "BASE_ASSET" },
        {
          ...USDC_ASSET,
          id: "USDG_SOL_TEST",
          issuerAddress: WELL_KNOWN_TOKENS.USDG.mints.devnet.address,
        },
        USDC_ASSET,
      ],
    });

    await expect(transfer.asset({ mint: USDC })).resolves.toEqual({
      assetId: "USDC_SOL_TEST",
      decimals: 6,
    });
    expect(sent).toEqual([
      {
        method: "GET",
        path: "/v1/supported_assets",
        maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
      },
    ]);
  });

  it.each<[string, Record<string, unknown>[]]>([
    ["under another mint only", [{ ...USDC_ASSET, issuerAddress: SOL_MINT }]],
    ["twice", [USDC_ASSET, { ...USDC_ASSET, id: "USDC_SOL_TEST_2" }]],
    ["without decimals", [{ ...USDC_ASSET, decimals: undefined }]],
    ["with more decimals than a token has", [{ ...USDC_ASSET, decimals: 19 }]],
  ])("answers no asset for a mint the catalogue lists %s", async (_case, catalogue) => {
    const { transfer } = fireblocksAnswering({ status: 200, body: catalogue });

    await expect(transfer.asset({ mint: USDC })).resolves.toBeNull();
  });

  it.each<[string, AddressBookEntry[], DestinationState]>([
    ["an approved entry", [{ ...PAYEE, status: "APPROVED" }], "approved"],
    [
      "an approved entry past its activation time",
      [{ ...PAYEE, status: "APPROVED", activationTime: "2020-01-01T00:00:00.000Z" }],
      "approved",
    ],
    [
      "an approved entry before its activation time",
      [{ ...PAYEE, status: "APPROVED", activationTime: "2999-01-01T00:00:00.000Z" }],
      "pending",
    ],
    [
      "an approved entry with an unreadable activation time",
      [{ ...PAYEE, status: "APPROVED", activationTime: "soon" }],
      "pending",
    ],
    ["an entry waiting for approval", [{ ...PAYEE, status: "WAITING_FOR_APPROVAL" }], "pending"],
    ["a rejected entry", [{ ...PAYEE, status: "REJECTED" }], "not_whitelisted"],
    [
      "an approved entry for another asset",
      [{ ...PAYEE, id: "SOL_TEST", status: "APPROVED" }],
      "not_whitelisted",
    ],
    [
      "an approved entry for another address",
      [{ ...PAYEE, address: otherAddress, status: "APPROVED" }],
      "not_whitelisted",
    ],
    ["no entry", [], "not_whitelisted"],
  ])("answers a destination the address book holds as %s as %s", async (_case, entries, state) => {
    const { transfer } = addressBooks(entries, []);

    await expect(
      transfer.destination({ assetId: "USDC_SOL_TEST", address: recipient })
    ).resolves.toBe(state);
  });

  it("reads both address books for a destination under the list response cap", async () => {
    const { sent, transfer } = addressBooks([], [{ ...PAYEE, status: "APPROVED" }]);

    await expect(
      transfer.destination({ assetId: "USDC_SOL_TEST", address: recipient })
    ).resolves.toBe("approved");
    expect(sent).toEqual([
      {
        method: "GET",
        path: "/v1/external_wallets",
        maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
      },
      {
        method: "GET",
        path: "/v1/internal_wallets",
        maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
      },
    ]);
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

  it("reads a vault by its id, with whether it holds the asset's wallet", async () => {
    const { sent, send } = vaultAnswering({
      status: 200,
      body: { id: "7", name: "Treasury", assets: [{ id: "SOL_TEST" }] },
    });

    await expect(fireblocksProvider.vaults.read(send, "7", "SOL_TEST")).resolves.toEqual({
      id: "7",
      name: "Treasury",
      hasSolanaWallet: true,
    });
    expect(sent).toEqual([{ method: "GET", path: "/v1/vault/accounts/7" }]);
  });

  it("refuses a vault answer about another vault as a conflict", async () => {
    const { send } = vaultAnswering({
      status: 200,
      body: { id: "8", name: "Treasury", assets: [{ id: "SOL_TEST" }] },
    });

    await expect(fireblocksProvider.vaults.read(send, "7", "SOL_TEST")).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
});

describe("fireblocksProvider account", () => {
  function fireblocksAccount() {
    const account = custodyAccountOf("fireblocks");
    assert.isDefined(account);
    return account;
  }

  it("binds a stored vault wallet id to its vault account", () => {
    expect(fireblocksAccount().fromWallet("fb_7")).toEqual({ vaultAccountId: "7" });
  });

  it.each(["7", "fb_", "fb_vault-7", "fb_7a", "fb_-7", "fb_ 7"])(
    "binds no account to the wallet id %j",
    (walletId) => {
      expect(fireblocksAccount().fromWallet(walletId)).toBeNull();
    }
  );

  it.each([
    ["the same vault account", "7", true],
    ["another vault account", "8", false],
    ["the same number written another way", "07", false],
  ] as const)("matches vault 7's binding against %s as %s", (_case, vaultAccountId, matches) => {
    expect(fireblocksAccount().matches({ vaultAccountId: "7" }, { vaultAccountId })).toBe(matches);
  });

  it("reads a binding of exactly one vault account id", () => {
    expect(fireblocksAccount().schema.parse({ vaultAccountId: "7" })).toEqual({
      vaultAccountId: "7",
    });
  });

  it.each<Record<string, unknown>>([
    { vaultAccountId: "7", assetId: "SOL_TEST" },
    { vaultAccountId: "vault-7" },
    {},
  ])("refuses the binding %j", (bound) => {
    expect(fireblocksAccount().schema.safeParse(bound).success).toBe(false);
  });
});

function vaultAnswering(response: ProviderResponse) {
  const { sent, sender } = recordingSender(async () => response);
  const send: Send = (request) => sender(request, new AbortController().signal);
  return { sent, send };
}

import { address } from "@solana/kit";
import { aroundEach, describe, expect, it, vi } from "vitest";
import { inClusterScope } from "#/test/cluster-scope";
import { privyTransfer } from "./transfer";

const wallet = {
  walletId: "wallet-1",
  address: address("11111111111111111111111111111111"),
  privyOwnerId: "q",
};
const terms = {
  externalId: "payment-1",
  destinationAddress: "So11111111111111111111111111111111111111112",
  amount: "1.5",
  assetId: "sol",
  wallet,
  note: "example",
};
const ref = { by: "external_id", id: terms.externalId } as const;
const body = {
  source: { chain: "solana_devnet", asset: "sol" },
  amount: "1.5",
  reference_id: terms.externalId,
  destination: { address: terms.destinationAddress },
};
const intent = {
  intent_type: "TRANSFER",
  intent_id: "intent-1",
  resource_id: wallet.walletId,
  status: "pending",
  request_details: { method: "POST", body },
};
const ok = (body: unknown) => ({ status: 200, body });
const action = {
  type: "transfer",
  wallet_id: wallet.walletId,
  reference_id: terms.externalId,
  source_chain: "solana_devnet",
  source_asset: "sol",
  source_amount: "1.5",
  destination_address: terms.destinationAddress,
  destination_amount: "1.5",
  status: "succeeded",
  steps: [
    {
      type: "svm_transaction",
      status: "confirmed",
      caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
      transaction_signature: "1".repeat(64),
    },
  ],
};
describe("Privy transfer intents", () => {
  aroundEach((run) => inClusterScope("devnet", run));
  it("requests one review with an owner binding, no RPC or direct transfer", async () => {
    const send = vi.fn().mockResolvedValue(ok(intent));
    expect(await privyTransfer.create(send, terms)).toMatchObject({
      phase: "pending",
      providerId: "intent-1",
    });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      method: "POST",
      path: "/intents/wallets/wallet-1/transfer",
      body: { ...body, sdp_owner_id: "q", sdp_address: wallet.address },
    });
  });
  it("refuses an unowned wallet before submission", async () => {
    const send = vi.fn();
    await expect(
      privyTransfer.create(send, { ...terms, wallet: { ...wallet, privyOwnerId: undefined } })
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it("recovers the original intent after a lost response with reads alone", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(ok({ data: [], next_cursor: "more" }))
      .mockResolvedValueOnce(ok({ data: [intent] }));
    expect(await privyTransfer.read(send, ref, terms)).toMatchObject({ phase: "pending" });
    expect(send.mock.calls.map(([request]) => request.method)).toEqual(["GET", "GET"]);
  });
  it("follows every cursor and finds a sixth-page intent without resubmitting", async () => {
    const send = vi.fn(async ({ path, method }: { path: string; method: string }) => {
      expect(method).toBe("GET");
      const params = new URL(path, "https://example.test").searchParams;
      expect(params.get("resource_id")).toBe(wallet.walletId);
      const page = params.has("cursor") ? Number(params.get("cursor")) : 1;
      return page === 6 ? ok({ data: [intent] }) : ok({ data: [], next_cursor: String(page + 1) });
    });
    expect(await privyTransfer.read(send, ref, terms)).toMatchObject({ phase: "pending" });
    expect(send).toHaveBeenCalledTimes(6);
  });
  it("stops a cursor cycle without declaring absence", async () => {
    const send = vi.fn().mockResolvedValue(ok({ data: [], next_cursor: "cycle" }));
    await expect(privyTransfer.read(send, ref, terms)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("rejects incomplete recovery terms before contacting Privy", async () => {
    const send = vi.fn();
    for (const patch of [{ amount: undefined }, { destinationAddress: undefined }]) {
      await expect(privyTransfer.read(send, ref, { ...terms, ...patch })).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps an unresolved reference ambiguous", async () => {
    await expect(privyTransfer.read(async () => ok({ data: [] }), ref, terms)).rejects.toThrow();
  });
  it.each([
    ["rejected", "cancelled"],
    ["expired", "cancelled"],
    ["dismissed", "cancelled"],
    ["processing", "executing"],
    ["failed", "failed"],
  ])("maps %s", async (status, phase) => {
    expect(
      await privyTransfer.read(async () => ok({ ...intent, status }), ref, {
        ...terms,
        providerId: intent.intent_id,
      })
    ).toMatchObject({ phase });
  });
  it.each([
    { resource_id: "another" },
    { intent_id: "another" },
    { intent_type: "RPC" },
    { request_details: { method: "POST", body: { ...body, amount: "7" } } },
  ])("refuses mismatched intent %j", async (patch) => {
    await expect(
      privyTransfer.read(async () => ok({ ...intent, ...patch }), ref, {
        ...terms,
        providerId: intent.intent_id,
      })
    ).rejects.toThrow();
  });
  it("requires a confirmed action after quorum approval", async () => {
    const read = (actions: unknown[]) =>
      privyTransfer.read(
        vi
          .fn()
          .mockResolvedValueOnce(ok({ ...intent, status: "executed" }))
          .mockResolvedValueOnce(ok({ actions })),
        ref,
        { ...terms, providerId: intent.intent_id }
      );
    expect(await read([])).toMatchObject({ phase: "executing", providerStatus: "executed" });
    expect(await read([{ ...action, status: "pending" }])).toMatchObject({
      phase: "executing",
      providerStatus: "executed",
      providerSubStatus: "pending",
    });
    expect(await read([action])).toMatchObject({
      phase: "completed",
      settlement: { netAmount: "1.5" },
    });
    for (const patch of [
      { reference_id: "other" },
      { wallet_id: "other" },
      { source_asset: "usdc" },
      { source_amount: undefined },
      { destination_amount: null },
      { steps: [] },
      { source_chain: "solana" },
      { destination_address: "other" },
    ])
      await expect(read([{ ...action, ...patch }])).rejects.toThrow();
  });
});

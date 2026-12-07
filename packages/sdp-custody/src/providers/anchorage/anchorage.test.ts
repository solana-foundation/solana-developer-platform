import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { address } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCustodyClient } from "#/client";
import type { Send } from "#/provider";
import { inClusterScope } from "#/test/cluster-scope";
import { anchoragePages, anchorageTransfer, resolveAnchorageAsset } from "./api";
import { anchorageProvider } from "./definition";
import { createAnchorageSender } from "./sender";

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing test value");
  return value;
}

const source = address("11111111111111111111111111111111");
const destination = address("So11111111111111111111111111111111111111112");
const intent = {
  purpose: "REBALANCE" as const,
  trustedDestinationId: "td-1",
  amount: "0.1",
  destinationAddress: destination,
};
const seed = "01".repeat(32);
const signature =
  "4hXTCkRzt9WyecNzV1XPgCDfGAZzQKNxLXgynz5QDuWJ5NFkqjAvuA3P73N5MtZ7e8KQLD6tPBm53RsNkUqJZiy";
const row = {
  id: "withdrawal-1",
  walletId: "wallet-1",
  assetType: "SOL",
  transactionType: "WITHDRAW" as const,
  description: "SDP payment-1",
  status: "SUCCESS" as const,
  amount: { quantity: "-0.1", assetType: "SOL" },
  destinationAddresses: [destination],
  blockchainTxId: signature,
  fee: { quantity: "-0.000005", assetType: "SOL" },
};
afterEach(() => vi.restoreAllMocks());
describe("Anchorage signed transport", () => {
  it.each(["devnet", "mainnet-beta"] as const)(
    "signs exact bytes and uses the %s host without redirects or retries",
    async (cluster) => {
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: {} }));
      await inClusterScope(cluster, () =>
        createAnchorageSender({ apiKey: "test-key", signingKeyHex: seed })(
          {
            method: "POST",
            path: "/v2/transactions/withdrawal?foo=bar",
            body: { idempotentId: "payment-1", description: "ü" },
          },
          AbortSignal.timeout(1000)
        )
      );
      const [url, init] = required(fetch.mock.calls[0]);
      expect(url).toBe(
        `${cluster === "devnet" ? "https://api.anchorage-staging.com" : "https://api.anchorage.com"}/v2/transactions/withdrawal?foo=bar`
      );
      const headers = new Headers(required(init).headers);
      const key = createPrivateKey({
        key: Buffer.concat([
          Buffer.from("302e020100300506032b657004220420", "hex"),
          Buffer.from(seed, "hex"),
        ]),
        format: "der",
        type: "pkcs8",
      });
      expect(
        verify(
          null,
          Buffer.from(
            `${headers.get("Api-Timestamp")}POST/v2/transactions/withdrawal?foo=bar${required(init).body}`
          ),
          createPublicKey(key),
          Buffer.from(required(headers.get("Api-Signature")), "hex")
        )
      ).toBe(true);
      expect(headers.get("Api-Access-Key")).toBe("test-key");
      expect(headers.has("Idempotency-Key")).toBe(false);
      expect(required(init).redirect).toBe("error");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );
  it("refuses malformed signing keys", () =>
    expect(() => createAnchorageSender({ apiKey: "test", signingKeyHex: "bad" })).toThrow());
});
describe("Anchorage custody contract", () => {
  const hooks = { admit: vi.fn(async () => {}), onCall: vi.fn() };
  it("submits a quorum withdrawal with a stable ID, inherited AML, and no direct signer", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: {
          data: {
            id: "td-1",
            type: "crypto",
            crypto: {
              address: destination,
              networkId: "SOL",
              assetType: "SOL",
              isNetworkLevel: true,
            },
          },
        },
      })
      .mockResolvedValueOnce({ status: 201, body: { data: { withdrawalId: "withdrawal-1" } } });
    const client = createCustodyClient(anchorageProvider, send, hooks);
    expect(client.sign).toBeUndefined();
    expect(client.proposal).toBeUndefined();
    const result = await inClusterScope("devnet", () =>
      required(client.transfer).create({
        externalId: "payment-1",
        wallet: { walletId: "anchorage_wallet-1", address: source },
        assetId: "SOL",
        amount: "0.1",
        destinationAddress: destination,
        note: "local memo",
        anchorage: intent,
      })
    );
    expect(result).toMatchObject({ phase: "pending", providerId: "withdrawal-1" });
    expect(required(send.mock.calls[1])[0]).toEqual({
      method: "POST",
      path: "/v2/transactions/withdrawal",
      body: {
        source: { type: "WALLET", id: "wallet-1" },
        destination: { type: "TRUSTED_DESTINATION", id: "td-1" },
        assetType: "SOL",
        amount: "0.1",
        idempotentId: "payment-1",
        description: "SDP payment-1",
        withdrawalAmlQuestionnaire: {
          purpose: "REBALANCE",
          originatorType: "MY_ORGANIZATION",
          useTrustedDestinationAml: true,
        },
      },
    });
  });
  it.each([
    "INITIATING",
    "NEEDS_APPROVAL",
    "INPROGRESS",
    "REJECTED",
    "FAILURE",
    "EXPIRED",
    "SUCCESS",
  ] as const)("maps %s without treating acceptance as settlement", (status) => {
    const phases = {
      INITIATING: "pending",
      NEEDS_APPROVAL: "pending",
      INPROGRESS: "executing",
      REJECTED: "cancelled",
      FAILURE: "failed",
      EXPIRED: "failed",
      SUCCESS: "completed",
    };
    expect(anchorageTransfer({ ...row, status }).phase).toBe(phases[status]);
  });
  it("normalizes source-side debits and fees", () =>
    expect(anchorageTransfer(row)).toMatchObject({
      settlement: {
        amount: "0.1",
        netAmount: "0.1",
        networkFee: { amount: "0.000005", asset: "SOL" },
      },
    }));
  it.each([
    { blockchainTxId: undefined },
    { destinationAddresses: [] },
    { amount: { quantity: "0.1", assetType: "SOL" } },
  ])("refuses incomplete or inconsistent settlement %j", (patch) =>
    expect(() => anchorageTransfer({ ...row, ...patch })).toThrow()
  );
  it("refuses a changed wallet or asset on a direct read", async () => {
    const client = createCustodyClient(
      anchorageProvider,
      async () => ({ status: 200, body: { data: row } }),
      hooks
    );
    await expect(
      required(client.transfer).read(
        { by: "provider_id", id: row.id },
        {
          wallet: { walletId: "another-wallet", address: source },
          assetId: "SOL",
          anchorage: intent,
        }
      )
    ).rejects.toMatchObject({ kind: "conflict" });
  });
  it("recovers a lost create response by exact correlation, without sending again", async () => {
    const send = vi.fn<Send>(async () => ({
      status: 200,
      body: { data: [row], page: { next: null } },
    }));
    const client = createCustodyClient(anchorageProvider, send, hooks);
    await expect(
      inClusterScope("devnet", () =>
        required(client.transfer).read(
          { by: "external_id", id: "payment-1" },
          { wallet: { walletId: "wallet-1", address: source }, assetId: "SOL", anchorage: intent }
        )
      )
    ).resolves.toMatchObject({ phase: "completed" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(required(send.mock.calls[0])[0].method).toBe("GET");
  });
  it.each([{ amount: { quantity: "-9", assetType: "SOL" } }, { destinationAddresses: [source] }])(
    "refuses a pending history match with different terms before cancellation (%j)",
    async (patch) => {
      const send = vi.fn<Send>(async () => ({
        status: 200,
        body: { data: [{ ...row, status: "NEEDS_APPROVAL", ...patch }], page: { next: null } },
      }));
      const client = createCustodyClient(anchorageProvider, send, hooks);
      await expect(
        inClusterScope("devnet", () =>
          required(client.transfer).read(
            { by: "external_id", id: "payment-1" },
            { wallet: { walletId: "wallet-1", address: source }, assetId: "SOL", anchorage: intent }
          )
        )
      ).rejects.toMatchObject({ kind: "conflict" });
      expect(send).toHaveBeenCalledTimes(1);
    }
  );
  it("does not infer nonacceptance from an absent correlation marker", async () => {
    const client = createCustodyClient(
      anchorageProvider,
      async () => ({ status: 200, body: { data: [], page: { next: null } } }),
      hooks
    );
    await expect(
      inClusterScope("devnet", () =>
        required(client.transfer).read(
          { by: "external_id", id: "payment-1" },
          { wallet: { walletId: "wallet-1", address: source }, assetId: "SOL", anchorage: intent }
        )
      )
    ).rejects.toMatchObject({ kind: "no_answer", outcome: "unknown" });
  });
  it("never forwards credentials to a pagination host or widened wallet query", async () => {
    for (const next of [
      "https://evil.example/v2/transactions?walletId=wallet-1",
      "/v2/transactions?walletId=other",
      "/v2/transactions?walletId=wallet-1&walletId=other",
      "/v2/transactions?walletId=wallet-1&afterId=a&afterId=b",
    ]) {
      const send = vi.fn(async () => ({ status: 200, body: { data: [], page: { next } } }));
      await expect(
        inClusterScope("devnet", () => anchoragePages(send, "/v2/transactions?walletId=wallet-1"))
      ).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
  it("uses exact mint and network, not USDC's symbol", async () => {
    const send = vi.fn(async () => ({
      status: 200,
      body: {
        data: [
          { assetType: "USDC", networkId: "ETH", decimals: 6, onchainIdentifier: destination },
          { assetType: "USDC_SOL", networkId: "SOL", decimals: 6, onchainIdentifier: destination },
        ],
      },
    }));
    await expect(
      inClusterScope("devnet", () => resolveAnchorageAsset(send, destination))
    ).resolves.toMatchObject({ assetType: "USDC_SOL" });
  });
  it.each([
    [204, true],
    [409, false],
  ] as const)(
    "interprets cancellation HTTP %s as acknowledgment only",
    async (status, expected) => {
      const client = createCustodyClient(
        anchorageProvider,
        async () => ({ status, body: null }),
        hooks
      );
      await expect(required(client.transfer).cancel("withdrawal-1")).resolves.toBe(expected);
    }
  );
});

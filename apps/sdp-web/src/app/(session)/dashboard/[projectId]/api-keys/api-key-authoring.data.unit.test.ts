import { describe, expect, it } from "vitest";
import { sdpApiClientAnswering } from "@/test/sdp-api-client";
import { syntheticWalletAddress } from "@/test/wallets";
import { fetchApiKeyAuthoringWallets } from "./api-key-authoring.data";

const WALLET = {
  id: "wallet_a",
  walletId: "wallet_a",
  publicKey: syntheticWalletAddress(1),
  label: "Treasury",
  isRuntimeExecutionAllowed: true,
};

describe("fetchApiKeyAuthoringWallets", () => {
  it("returns the Project's wallets, read without their balances", async () => {
    const { client, paths } = sdpApiClientAnswering(() =>
      Response.json({ data: { wallets: [WALLET] } })
    );

    await expect(fetchApiKeyAuthoringWallets(client)).resolves.toEqual([WALLET]);
    expect(paths).toEqual(["/v1/wallets"]);
  });
});

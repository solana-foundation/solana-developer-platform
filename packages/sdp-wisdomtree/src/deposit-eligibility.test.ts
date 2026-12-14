import { WisdomTreeEarnClient } from "@sdp/earn/providers/wisdomtree/client";
import * as connectApi from "@sdp/earn/providers/wisdomtree/connect";
import type { EarnRuntimeContext } from "@sdp/earn/types";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import {
  WISDOMTREE_FUNDS,
  WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS,
} from "@sdp/types/wisdomtree-programs";
import { address, getAddressDecoder } from "@solana/kit";
import { AccountState, findAssociatedTokenPda, getTokenEncoder } from "@solana-program/token-2022";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WisdomTreeChainAccount, WisdomTreeChainReader } from "./chain";
import { WisdomTreeVaultDirectClient } from "./client";
import { WISDOMTREE_CREDENTIAL_FIXTURE } from "./credential-fixtures.test-helper";
import { hasWisdomTreeDepositCredential } from "./deposit-eligibility";
import { fakeReader, wtgxxMintAccountData } from "./fixtures.test-helper";
import { encodeWisdomTreeFundTokenAccount } from "./token-account";

const fund = WISDOMTREE_FUNDS[0];
const owner = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
// WTGXX mainnet account, verified 2026-12-08 at finalized slot 479074550.
const configAddress = "3C5FTq2FBUuko1CFyRNpdES1CX7R5YUx3ZWWg5QuVnm5";
const tokenProgram = SPL_TOKEN_PROGRAMS["token-2022"];

const runtime: EarnRuntimeContext = { environment: "production", env: {} };
const input = { providerReference: fund.mint, owner };

function offlineClient(reader: WisdomTreeChainReader) {
  return new WisdomTreeVaultDirectClient(
    async () => "http://offline.invalid",
    (_label, run) => run(() => {}),
    () => reader
  );
}

async function fundAccountAddress(wallet: string) {
  const [ata] = await findAssociatedTokenPda({
    owner: address(wallet),
    mint: address(fund.mint),
    tokenProgram: address(tokenProgram),
  });
  return ata;
}

async function fixture() {
  const hook = WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS["mainnet-beta"];
  if (hook === undefined) throw new Error("Expected the WisdomTree mainnet deployment");
  const config = {
    owner: hook,
    data: Uint8Array.from(
      Buffer.from(
        "bljic+HqpIrMcP0CzO6zIXKD2YJ+rbavRzvFG9gAln1Hj8fdzPSLXO7bQxUSc2cNGYc/VRYWeU/NQyHCypwilSISuUugo0lWAXH1HhiXz5dCaZX/21P3MLIPnJePO3v8l7/gdGBy3eq9D7idhU8Co5tnHlMis/Y2rK26X9XVatOmwnB4gu7QJf3+",
        "base64"
      )
    ),
  };
  const mintAddress = getAddressDecoder().decode(config.data.subarray(40, 72));
  const [credentialAddress] = await findAssociatedTokenPda({
    owner,
    mint: mintAddress,
    tokenProgram: address(tokenProgram),
  });
  const mint = { owner: tokenProgram, data: new Uint8Array(82) };
  mint.data[45] = 1;
  const credential: WisdomTreeChainAccount = {
    owner: tokenProgram,
    data: Uint8Array.from(
      getTokenEncoder().encode({
        mint: mintAddress,
        owner,
        amount: 1n,
        delegate: null,
        state: AccountState.Initialized,
        isNative: null,
        delegatedAmount: 0n,
        closeAuthority: null,
        extensions: null,
      })
    ),
  };
  const accounts: Record<string, WisdomTreeChainAccount> = {
    [configAddress]: config,
    [mintAddress]: mint,
    [credentialAddress]: credential,
  };
  return { config, mint, credential, accounts, mintAddress, credentialAddress };
}

afterEach(() => vi.restoreAllMocks());

describe("WisdomTree on-chain deposit eligibility", () => {
  it("decodes the real issuer mint and a real active holder's credential", async () => {
    const f = await fixture();
    const real = WISDOMTREE_CREDENTIAL_FIXTURE;
    const reader = fakeReader({
      [configAddress]: f.config,
      [real.mintAddress]: {
        owner: tokenProgram,
        data: Uint8Array.from(Buffer.from(real.mintDataBase64, "base64")),
      },
      [real.holderAddress]: {
        owner: tokenProgram,
        data: Uint8Array.from(Buffer.from(real.holderDataBase64, "base64")),
      },
    });
    expect(await hasWisdomTreeDepositCredential(reader, fund, real.holderOwner)).toBe(true);
    expect(reader.requests).toEqual([
      [configAddress],
      [real.mintAddress, real.holderAddress, await fundAccountAddress(real.holderOwner)],
    ]);
  });

  it("ignores unknown account extensions after the verified token base", async () => {
    const f = await fixture();
    const extended = new Uint8Array(180);
    extended.set(f.credential.data);
    extended.fill(255, 165);
    f.credential.data = extended;
    expect(await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)).toBe(true);
  });

  it("reports a missing cluster deployment as configuration failure", async () => {
    await expect(
      hasWisdomTreeDepositCredential(fakeReader({}), { ...fund, cluster: "devnet" }, owner)
    ).rejects.toMatchObject({ code: "CLUSTER_UNSUPPORTED" });
  });
  it("requires the issuer's live credential and reads every account once in two requests", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    expect(await hasWisdomTreeDepositCredential(reader, fund, owner)).toBe(true);
    expect(reader.requests).toEqual([
      [configAddress],
      [f.mintAddress, f.credentialAddress, await fundAccountAddress(owner)],
    ]);
  });

  it("rechecks the fund account after approval even when the credential stays active", async () => {
    const f = await fixture();
    const ata = await fundAccountAddress(owner);
    const data = encodeWisdomTreeFundTokenAccount(address(fund.mint), owner);
    f.accounts[ata] = { owner: tokenProgram, data };
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
    vi.spyOn(WisdomTreeEarnClient.prototype, "checkDepositEligibility").mockResolvedValue({
      eligible: true,
    });
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    data[108] = AccountState.Frozen;
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({
      eligible: false,
      reason: "This WisdomTree deposit is unavailable for the selected wallet and fund.",
    });
    data[108] = AccountState.Initialized;
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    expect(reader.requests).toHaveLength(6);
  });

  it("fails closed on a malformed destination instead of treating it as absent", async () => {
    const f = await fixture();
    f.accounts[await fundAccountAddress(owner)] = { owner: tokenProgram, data: new Uint8Array(12) };
    await expect(
      hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
  });

  it.each(["wrong mint", "wrong wallet", "wrong program", "uninitialized"])(
    "refuses an existing fund account with %s state",
    async (problem) => {
      const f = await fixture();
      const data = encodeWisdomTreeFundTokenAccount(
        problem === "wrong mint" ? f.mintAddress : address(fund.mint),
        problem === "wrong wallet" ? f.credentialAddress : owner
      );
      if (problem === "uninitialized") data[108] = AccountState.Uninitialized;
      f.accounts[await fundAccountAddress(owner)] = {
        owner: problem === "wrong program" ? SPL_TOKEN_PROGRAMS["spl-token"] : tokenProgram,
        data,
      };
      expect(await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)).toBe(false);
    }
  );

  it("reads the destination once across preparation and refuses a frozen account at build", async () => {
    const f = await fixture();
    const ata = await fundAccountAddress(owner);
    const data = encodeWisdomTreeFundTokenAccount(address(fund.mint), owner, 1n);
    data[108] = AccountState.Frozen;
    f.accounts[fund.mint] = { owner: tokenProgram, data: wtgxxMintAccountData() };
    f.accounts[ata] = { owner: tokenProgram, data };
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
    vi.spyOn(WisdomTreeEarnClient.prototype, "checkDepositEligibility").mockResolvedValue({
      eligible: true,
    });
    vi.spyOn(connectApi, "getWisdomTreeOnReceiptWallet").mockResolvedValue(
      "ComputeBudget111111111111111111111111111111"
    );
    await expect(
      client.checkDepositEligibility(runtime, { ...input, phase: "before_build" })
    ).resolves.toEqual({ eligible: true });
    await expect(
      client.buildVaultDeposit(runtime, { ...input, amount: "1" })
    ).rejects.toMatchObject({
      code: "COMPLIANCE_APPROVAL_REQUIRED",
      message: "This WisdomTree deposit is unavailable for the selected wallet and fund.",
    });
    expect(reader.requests).toHaveLength(3);
    expect(reader.reads.filter((key) => key === ata)).toHaveLength(1);
  });

  it("requires the credential even when the builder will check the fund account", async () => {
    const f = await fixture();
    delete f.accounts[f.credentialAddress];
    expect(await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)).toBe(false);
    expect(
      await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner, "before_build")
    ).toBe(false);
  });

  it.each([
    ["burned", 64, 0],
    ["frozen", 108, AccountState.Frozen],
    ["uninitialized", 108, AccountState.Uninitialized],
    ["wrong mint", 0, 0],
    ["wrong wallet", 32, 0],
  ])("refuses a %s credential", async (_label, offset, value) => {
    const f = await fixture();
    f.credential.data[offset] = value;
    expect(await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)).toBe(false);
  });

  it("refuses an account owned by a counterfeit token program", async () => {
    const f = await fixture();
    f.credential.owner = SPL_TOKEN_PROGRAMS["spl-token"];
    expect(await hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)).toBe(false);
  });

  it.each(["config", "config owner", "fund identity", "discriminator", "mint", "credential"])(
    "fails closed on unreadable %s",
    async (part) => {
      const f = await fixture();
      switch (part) {
        case "config":
          delete f.accounts[configAddress];
          break;
        case "config owner":
          f.config.owner = tokenProgram;
          break;
        case "fund identity":
          f.config.data[8] = 0;
          break;
        case "discriminator":
          f.config.data[0] = 0;
          break;
        case "mint":
          f.mint.data[45] = 0;
          break;
        case "credential":
          f.credential.data = new Uint8Array(12);
          break;
      }
      await expect(
        hasWisdomTreeDepositCredential(fakeReader(f.accounts), fund, owner)
      ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
    }
  );

  it("propagates RPC failures and never caches an earlier approval", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    expect(await hasWisdomTreeDepositCredential(reader, fund, owner)).toBe(true);
    f.credential.data[108] = AccountState.Frozen;
    expect(await hasWisdomTreeDepositCredential(reader, fund, owner)).toBe(false);
    vi.spyOn(reader, "getAccount").mockRejectedValue(new Error("RPC unavailable"));
    await expect(hasWisdomTreeDepositCredential(reader, fund, owner)).rejects.toThrow(
      "RPC unavailable"
    );
  });

  it("requires BOTH Connect approval and the on-chain credential through the executing client's admission capability", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
    const connect = vi.spyOn(WisdomTreeEarnClient.prototype, "checkDepositEligibility");
    connect.mockResolvedValue({ eligible: false, reason: "Unavailable" });
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({
      eligible: false,
      reason: "Unavailable",
    });
    expect(reader.requests).toEqual([]);
    connect.mockResolvedValue({ eligible: true });
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    f.credential.data[64] = 0;
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({
      eligible: false,
      reason: "This WisdomTree deposit is unavailable for the selected wallet and fund.",
    });
  });
});

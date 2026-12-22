import * as connectApi from "@sdp/earn/providers/wisdomtree/connect";
import type { EarnRuntimeContext } from "@sdp/earn/types";
import { EARN_DEPOSIT_INELIGIBLE_MESSAGE } from "@sdp/types/earn-deposit-eligibility";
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
import { readWisdomTreeOnChainEligibility } from "./deposit-eligibility";
import {
  fakeReader,
  pausedWtgxxMintAccountData,
  wtgxxMintAccountData,
} from "./fixtures.test-helper";
import { encodeWisdomTreeFundTokenAccount } from "./token-account";
import { deriveExtraAccountMetasAddress, resolveTransferHookAccounts } from "./transfer-hook";

const fund = WISDOMTREE_FUNDS[0];
const owner = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
// WTGXX mainnet account, verified 2026-12-08 at finalized slot 479074550.
const configAddress = "3C5FTq2FBUuko1CFyRNpdES1CX7R5YUx3ZWWg5QuVnm5";
const tokenProgram = SPL_TOKEN_PROGRAMS["token-2022"];

const runtime: EarnRuntimeContext = { environment: "production", env: {} };
const input = { providerReference: fund.mint, owner };
const ineligible = {
  eligible: false,
  reason: EARN_DEPOSIT_INELIGIBLE_MESSAGE,
};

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
    [fund.mint]: { owner: tokenProgram, data: wtgxxMintAccountData() },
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
      [fund.mint]: f.accounts[fund.mint],
      [real.mintAddress]: {
        owner: tokenProgram,
        data: Uint8Array.from(Buffer.from(real.mintDataBase64, "base64")),
      },
      [real.holderAddress]: {
        owner: tokenProgram,
        data: Uint8Array.from(Buffer.from(real.holderDataBase64, "base64")),
      },
    });
    expect(await readWisdomTreeOnChainEligibility(reader, fund, real.holderOwner)).toEqual({
      eligible: true,
    });
    expect(reader.requests).toEqual([
      [configAddress],
      [real.mintAddress, real.holderAddress, await fundAccountAddress(real.holderOwner), fund.mint],
    ]);
  });

  it("ignores unknown account extensions after the verified token base", async () => {
    const f = await fixture();
    const extended = new Uint8Array(180);
    extended.set(f.credential.data);
    extended.fill(255, 165);
    f.credential.data = extended;
    expect(await readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)).toEqual({
      eligible: true,
    });
  });

  it("reports a missing cluster deployment as configuration failure", async () => {
    await expect(
      readWisdomTreeOnChainEligibility(fakeReader({}), { ...fund, cluster: "devnet" }, owner)
    ).rejects.toMatchObject({ code: "CLUSTER_UNSUPPORTED" });
  });
  it("requires the issuer's live credential and reads every account once in two requests", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    expect(await readWisdomTreeOnChainEligibility(reader, fund, owner)).toEqual({ eligible: true });
    expect(reader.requests).toEqual([
      [configAddress],
      [f.mintAddress, f.credentialAddress, await fundAccountAddress(owner), fund.mint],
    ]);
  });

  it("refuses a pause after preparing a first purchase, then sees the unpause", async () => {
    const { accounts } = await fixture();
    const reader = fakeReader(accounts);
    const client = offlineClient(reader);
    vi.spyOn(connectApi, "getWisdomTreeOnReceiptWallet").mockResolvedValue(
      "ComputeBudget111111111111111111111111111111"
    );
    expect(
      await client.checkDepositEligibility(runtime, { ...input, phase: "before_build" })
    ).toEqual({ eligible: true });
    await client.buildVaultDeposit(runtime, { ...input, amount: "1" });
    expect(reader.requests).toHaveLength(3);
    expect(reader.reads.filter((key) => key === fund.mint)).toHaveLength(1);

    accounts[fund.mint] = { owner: tokenProgram, data: pausedWtgxxMintAccountData() };
    await expect(client.checkDepositEligibility(runtime, input)).rejects.toMatchObject({
      code: "DEPOSIT_REFUSED",
    });
    accounts[fund.mint] = { owner: tokenProgram, data: wtgxxMintAccountData() };
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    expect(reader.requests).toHaveLength(7);
  });

  it("fails closed if the fund mint disappears before broadcast", async () => {
    const { accounts } = await fixture();
    delete accounts[fund.mint];
    await expect(
      offlineClient(fakeReader(accounts)).checkDepositEligibility(runtime, input)
    ).rejects.toMatchObject({ code: "MINT_MISMATCH" });
  });

  it("rechecks the fund account after approval even when the credential stays active", async () => {
    const f = await fixture();
    const ata = await fundAccountAddress(owner);
    const data = encodeWisdomTreeFundTokenAccount(address(fund.mint), owner);
    f.accounts[ata] = { owner: tokenProgram, data };
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    data[108] = AccountState.Frozen;
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({
      ...ineligible,
      restriction: "fund_frozen",
    });
    data[108] = AccountState.Initialized;
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    expect(reader.requests).toHaveLength(6);
  });

  it("fails closed on a malformed destination instead of treating it as absent", async () => {
    const f = await fixture();
    f.accounts[await fundAccountAddress(owner)] = { owner: tokenProgram, data: new Uint8Array(12) };
    await expect(
      readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)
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
      const reader = fakeReader(f.accounts);
      expect(await readWisdomTreeOnChainEligibility(reader, fund, owner)).toEqual(ineligible);
      if (problem === "uninitialized") return;
      // The freeze flag on a mismatched account cannot describe this wallet's fund.
      data[108] = AccountState.Frozen;
      expect(await readWisdomTreeOnChainEligibility(reader, fund, owner)).toEqual(ineligible);
    }
  );

  it("reads the destination once across preparation and refuses a frozen account at build", async () => {
    const f = await fixture();
    const ata = await fundAccountAddress(owner);
    const data = encodeWisdomTreeFundTokenAccount(address(fund.mint), owner, 1n);
    data[108] = AccountState.Frozen;
    f.accounts[ata] = { owner: tokenProgram, data };
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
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
      message: EARN_DEPOSIT_INELIGIBLE_MESSAGE,
    });
    expect(reader.requests).toHaveLength(3);
    expect(reader.reads.filter((key) => key === ata)).toHaveLength(1);
  });

  it("requires the credential even when the builder will check the fund account", async () => {
    const f = await fixture();
    delete f.accounts[f.credentialAddress];
    expect(await readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)).toEqual(
      ineligible
    );
    expect(
      await readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner, "before_build")
    ).toEqual(ineligible);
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
    expect(await readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)).toEqual(
      ineligible
    );
  });

  it("refuses an account owned by a counterfeit token program", async () => {
    const f = await fixture();
    f.credential.owner = SPL_TOKEN_PROGRAMS["spl-token"];
    expect(await readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)).toEqual(
      ineligible
    );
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
        readWisdomTreeOnChainEligibility(fakeReader(f.accounts), fund, owner)
      ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
    }
  );

  it("propagates RPC failures and never caches an earlier approval", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    expect(await readWisdomTreeOnChainEligibility(reader, fund, owner)).toEqual({ eligible: true });
    f.credential.data[108] = AccountState.Frozen;
    expect(await readWisdomTreeOnChainEligibility(reader, fund, owner)).toEqual(ineligible);
    vi.spyOn(reader, "getAccount").mockRejectedValue(new Error("RPC unavailable"));
    await expect(readWisdomTreeOnChainEligibility(reader, fund, owner)).rejects.toThrow(
      "RPC unavailable"
    );
  });

  it("reads the same credential account the fund's own transfer hook demands", async () => {
    const f = await fixture();
    const real = WISDOMTREE_CREDENTIAL_FIXTURE;
    const hook = address(f.config.owner);
    const mint = address(fund.mint);
    const source = await fundAccountAddress(owner);
    const destination = await fundAccountAddress(real.holderOwner);
    const fundAccount = (wallet: string) => ({
      owner: tokenProgram,
      data: encodeWisdomTreeFundTokenAccount(mint, address(wallet)),
    });
    const demanded = await resolveTransferHookAccounts(
      fakeReader({
        [configAddress]: f.config,
        [await deriveExtraAccountMetasAddress(hook, mint)]: {
          owner: hook,
          data: Uint8Array.from(Buffer.from(real.hookAccountListBase64, "base64")),
        },
        [source]: fundAccount(owner),
        [destination]: fundAccount(real.holderOwner),
      }),
      { hookProgram: hook, mint, source, destination, owner, amount: 1n }
    );
    // The issuer's live list ends with the sender's credential, then the receiver's.
    expect(demanded.slice(3, 5).map((account) => String(account.address))).toEqual([
      String(f.credentialAddress),
      real.holderAddress,
    ]);
  });

  it("decides on Solana alone, with no Connect login or request", async () => {
    const f = await fixture();
    const reader = fakeReader(f.accounts);
    const client = offlineClient(reader);
    const connect = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected request"));
    expect(runtime.env).toEqual({});
    expect(await client.checkDepositEligibility(runtime, input)).toEqual({ eligible: true });
    expect(reader.requests).toHaveLength(2);
    delete f.accounts[f.credentialAddress];
    expect(await client.checkDepositEligibility(runtime, input)).toEqual(ineligible);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses a fund outside the registry before any request", async () => {
    const reader = fakeReader({});
    expect(
      await offlineClient(reader).checkDepositEligibility(runtime, {
        ...input,
        providerReference: "UnknownWisdomTreeFund111111111111111111111111",
      })
    ).toEqual(ineligible);
    expect(reader.requests).toEqual([]);
  });
});

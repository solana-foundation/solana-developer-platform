import { runInClusterScope } from "@sdp/rpc/scope";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { ownerTokenBalanceReply } from "@/test/helpers/owner-token-balance";
import {
  failedBalanceCheck,
  failedOpeningCheck,
  LIGHTHOUSE_PROGRAM_ADDRESS,
  openingBalanceInstruction,
  payoutFloorBalance,
  payoutSwapBalanceFloor,
  readOwnerTokenBalance,
} from "./payout-balance-check";
import { createVaultDeadline } from "./vault-deadline";

const rpc = installClusterRpcResponder();
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const TOKEN_PROGRAM = SPL_TOKEN_PROGRAMS["spl-token"];
const TOKEN_2022_PROGRAM = SPL_TOKEN_PROGRAMS["token-2022"];
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const read = () =>
  runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    readOwnerTokenBalance(createVaultDeadline(), OWNER, USDC)
  );

async function ownerAccount(tokenProgram: string): Promise<string> {
  const [account] = await findAssociatedTokenPda({
    owner: address(OWNER),
    mint: address(USDC),
    tokenProgram: address(tokenProgram),
  });
  return account;
}

describe("readOwnerTokenBalance", () => {
  it("reads the mint and the owner's account in one request", async () => {
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({ mint: USDC, owner: OWNER, atoms: 1_250_000n })
    );

    await expect(read()).resolves.toEqual({
      tokenAccount: await ownerAccount(TOKEN_PROGRAM),
      exists: true,
      atoms: 1_250_000n,
      decimals: 6,
    });
    expect(rpc.calls.filter(({ method }) => method === "getMultipleAccounts")).toHaveLength(1);
    expect(rpc.calls.filter(({ method }) => method === "getAccountInfo")).toHaveLength(0);
  });

  it("picks the Token-2022 account for a Token-2022 mint", async () => {
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({
        mint: USDC,
        owner: OWNER,
        atoms: 7n,
        decimals: 9,
        mintProgram: TOKEN_2022_PROGRAM,
      })
    );

    await expect(read()).resolves.toEqual({
      tokenAccount: await ownerAccount(TOKEN_2022_PROGRAM),
      exists: true,
      atoms: 7n,
      decimals: 9,
    });
  });

  it("reads zero when the owner has no account under the mint's program", async () => {
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({ mint: USDC, owner: OWNER, atoms: null })
    );
    await expect(read()).resolves.toMatchObject({ exists: false, atoms: 0n });
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({
        mint: USDC,
        owner: OWNER,
        atoms: 5n,
        mintProgram: TOKEN_2022_PROGRAM,
        accountProgram: TOKEN_PROGRAM,
      })
    );
    await expect(read()).resolves.toMatchObject({ exists: false, atoms: 0n });
  });

  it("refuses an owner account that holds another mint", async () => {
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({
        mint: USDC,
        owner: OWNER,
        atoms: 5n,
        accountMint: WELL_KNOWN_TOKENS.USDG.mints.devnet.address,
      })
    );
    await expect(read()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});

describe("balance floors", () => {
  const balance = { tokenAccount: "account", exists: true, atoms: 2_000_000n, decimals: 6 };

  it("holds a payout swap to what the owner already had, and skips an empty account", () => {
    expect(payoutSwapBalanceFloor(balance)).toEqual({ tokenAccount: "account", atoms: 2_000_000n });
    expect(payoutSwapBalanceFloor({ ...balance, atoms: 0n })).toBeNull();
  });

  it("adds a plain exit's minimum to what the owner already had", () => {
    expect(payoutFloorBalance(balance, "99.9")).toEqual({
      tokenAccount: "account",
      atoms: 101_900_000n,
    });
  });
});

describe("openingBalanceInstruction", () => {
  const bytes = (instruction: { data: string }) => [...Buffer.from(instruction.data, "base64")];

  it("pins an existing account to exactly the balance preparation read", () => {
    const check = openingBalanceInstruction({
      tokenAccount: "account",
      exists: true,
      atoms: 2_000_000n,
      decimals: 6,
    });
    expect(check.accounts).toEqual([{ address: "account", role: 0 }]);
    // AssertTokenAccount, Amount == 2_000_000.
    expect(bytes(check)).toEqual([9, 4, 2, 0x80, 0x84, 0x1e, 0, 0, 0, 0, 0, 0]);
  });

  it("requires an absent account to be absent still", () => {
    const check = openingBalanceInstruction({
      tokenAccount: "account",
      exists: false,
      atoms: 0n,
      decimals: 6,
    });
    // AssertAccountInfo, DataLength == 0: a token account created since preparation fails it.
    expect(bytes(check)).toEqual([5, 4, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe("failedBalanceCheck", () => {
  it("matches only the balance check's own failure line", () => {
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: 0x1900`])).toBe(true);
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`])).toBe(false);
  });
});

describe("failedOpeningCheck", () => {
  const invoke = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`;
  const failed = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: custom program error: 0x1900`;
  const passed = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`;

  it("names the first Lighthouse instruction's failure, before the exit ran", () => {
    expect(failedOpeningCheck([invoke, failed])).toBe(true);
  });

  it("leaves the closing check's failure, after the opening one passed, to the payout floor", () => {
    expect(
      failedOpeningCheck([
        invoke,
        passed,
        "Program vault invoke [1]",
        "Program vault success",
        invoke,
        failed,
      ])
    ).toBe(false);
    expect(failedOpeningCheck([invoke, passed])).toBe(false);
  });
});

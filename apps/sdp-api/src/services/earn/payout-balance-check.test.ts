import { runInClusterScope } from "@sdp/rpc/scope";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { ownerTokenBalanceReply } from "@/test/helpers/owner-token-balance";
import {
  failedBalanceCheck,
  LIGHTHOUSE_PROGRAM_ADDRESS,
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
      atoms: 7n,
      decimals: 9,
    });
  });

  it("reads zero when the owner has no account under the mint's program", async () => {
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({ mint: USDC, owner: OWNER, atoms: null })
    );
    await expect(read()).resolves.toMatchObject({ atoms: 0n });
    rpc.respond("getMultipleAccounts", () =>
      ownerTokenBalanceReply({
        mint: USDC,
        owner: OWNER,
        atoms: 5n,
        mintProgram: TOKEN_2022_PROGRAM,
        accountProgram: TOKEN_PROGRAM,
      })
    );
    await expect(read()).resolves.toMatchObject({ atoms: 0n });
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
  const balance = { tokenAccount: "account", atoms: 2_000_000n, decimals: 6 };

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

describe("failedBalanceCheck", () => {
  it("matches only the balance check's own failure line", () => {
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: 0x1900`])).toBe(true);
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`])).toBe(false);
  });
});

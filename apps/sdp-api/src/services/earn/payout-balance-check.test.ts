import { address, getBase64Decoder } from "@solana/kit";
import {
  AccountState,
  findAssociatedTokenPda,
  getTokenEncoder,
} from "@solana-program/token";
import { runInClusterScope } from "@sdp/rpc/scope";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import {
  failedBalanceCheck,
  LIGHTHOUSE_PROGRAM_ADDRESS,
  readPayoutBalanceFloor,
} from "./payout-balance-check";
import { createVaultDeadline } from "./vault-deadline";

const rpc = installClusterRpcResponder();
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

function tokenAccount(amount: bigint, overrides: { mint?: string; owner?: string } = {}) {
  const data = getTokenEncoder().encode({
    mint: address(overrides.mint ?? USDC),
    owner: address(OWNER),
    amount,
    delegate: null,
    state: AccountState.Initialized,
    isNative: null,
    delegatedAmount: 0n,
    closeAuthority: null,
  });
  return {
    result: {
      context: { slot: 1 },
      value: {
        data: [getBase64Decoder().decode(data), "base64"],
        executable: false,
        lamports: 2_039_280,
        owner: overrides.owner ?? TOKEN_PROGRAM,
        rentEpoch: 0,
        space: data.length,
      },
    },
  };
}

const read = () =>
  runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    readPayoutBalanceFloor(createVaultDeadline(), OWNER, USDC)
  );

describe("readPayoutBalanceFloor", () => {
  it("returns the owner's deposit-token account and balance in one read", async () => {
    rpc.respond("getAccountInfo", () => tokenAccount(1_250_000n));
    const [expected] = await findAssociatedTokenPda({
      owner: address(OWNER),
      mint: address(USDC),
      tokenProgram: address(TOKEN_PROGRAM),
    });

    await expect(read()).resolves.toEqual({ tokenAccount: expected, atoms: 1_250_000n });
    expect(rpc.calls.filter((call) => call.method === "getAccountInfo")).toHaveLength(1);
  });

  it("needs no check when the owner holds none of the deposit token", async () => {
    rpc.respond("getAccountInfo", () => ({ result: { context: { slot: 1 }, value: null } }));
    await expect(read()).resolves.toBeNull();
    rpc.respond("getAccountInfo", () => tokenAccount(0n));
    await expect(read()).resolves.toBeNull();
  });

  it("refuses an account another program owns or that holds another mint", async () => {
    rpc.respond("getAccountInfo", () => tokenAccount(5n, { owner: TOKEN_2022_PROGRAM }));
    await expect(read()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    rpc.respond("getAccountInfo", () =>
      tokenAccount(5n, { mint: WELL_KNOWN_TOKENS.USDG.mints.devnet.address })
    );
    await expect(read()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});

describe("failedBalanceCheck", () => {
  it("names only the balance check's own failure", () => {
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: 0x1900`])).toBe(true);
    expect(failedBalanceCheck([`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`])).toBe(false);
    expect(failedBalanceCheck(["Program log: Error: insufficient funds"])).toBe(false);
  });
});

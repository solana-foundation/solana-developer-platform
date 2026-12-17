import { runInClusterScope } from "@sdp/rpc/scope";
import {
  JUPITER_AGGREGATOR_PROGRAM_ID as JUPITER,
  JUPITER_SWAP_SPONSORED_VENUES,
} from "@sdp/types/jupiter-swap-programs";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { createDepositSwapBuilder, LIGHTHOUSE } from "./jupiter-ledger-refund";
import { createVaultDeadline } from "./vault-deadline";
import { bindSwapDeposit } from "./vault-wallet.service";

const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const usdt = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const owner = "CP1aRee23NZzZYdKf6FWmnUxa8QwJ7FQ2uCxuoK4PqoC";
const usdcAta = "7Z63w5rYAFq3eNoqeGdhrgcnS5kk9TxQtmCpgrv4A3eu";
const usdtAta = "DvaFVnviSV3ZXBdkr3J9EAkzbqagQAwJGMjSgPw617AK";
const request = { inputMint: usdt, outputMint: usdc, owner, amount: "1000", slippageBps: 2 };
const configured = {
  ...env,
  JUPITER_SWAP_API_KEY: "test",
  JUPITER_SWAP_API_URL: "https://jupiter.invalid/swap/v2",
};
const meta = (pubkey: string, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});

// Trimmed direct Whirlpool route from /build. The probe amount only sizes
// the requested quote. The emitted ledger route must not spend that amount.
function response(reverse: boolean) {
  const [inputMint, outputMint, source, destination] = reverse
    ? [usdc, usdt, usdcAta, usdtAta]
    : [usdt, usdc, usdtAta, usdcAta];
  const data = Buffer.from(
    reverse
      ? "u2T6zDHErxSADAMAAAAAABkNAwAAAAAAAgAAAAAAAQAAABEBECcAAQ=="
      : "u2T6zDHErxQAypo7AAAAAAcEjDsAAAAAAgAAAAAAAQAAABEAECcAAQ==",
    "base64"
  );
  if (reverse) data.writeBigUInt64LE(200003n, 8);
  return {
    inputMint,
    outputMint,
    inAmount: data.readBigUInt64LE(8).toString(),
    outAmount: data.readBigUInt64LE(16).toString(),
    slippageBps: 2,
    otherAmountThreshold: reverse ? "199922" : "998832009",
    setupInstructions: [
      {
        programId: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        accounts: [
          meta(owner, true, true),
          meta(destination, true),
          meta(owner),
          meta(outputMint),
          meta("11111111111111111111111111111111"),
          meta(TOKEN_PROGRAM_ADDRESS),
        ],
        data: "AQ==",
      },
    ],
    swapInstruction: {
      programId: JUPITER,
      data: data.toString("base64"),
      accounts: [
        meta(owner, false, true),
        meta(source, true),
        meta(destination, true),
        meta(inputMint),
        meta(outputMint),
        meta(TOKEN_PROGRAM_ADDRESS),
        meta(TOKEN_PROGRAM_ADDRESS),
        meta(JUPITER),
        meta("D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf"),
        meta(JUPITER),
        meta(JUPITER_SWAP_SPONSORED_VENUES.Whirlpool),
        meta(TOKEN_PROGRAM_ADDRESS),
        meta(owner),
        meta("4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4", true),
        meta(usdcAta, true),
        meta("4oY1eVHJrt7ywuFoQnAZwto4qcQip1QhYMAhD11PU4QL", true),
        meta(usdtAta, true),
        meta("4dSG9tKHZR4CAictyEnH9XuGZyKapodWXq5xyg7uFwE9", true),
        meta("FqFkv2xNNCUyx1RYV61pGZ9AMzGfgcD8uXC9zCF5JKnR", true),
        meta("8kZSTVuV7C4GD9ZVR4wDtRSXv1SvsSQPfqUbthueRNGV", true),
        meta("2B48L1ACPvVb67UKeSMkUGdzrnhvNMm6pFt2nspGKxs4", true),
        meta("3NxDBWt55DZnEwwQ2bhQ3xWG8Jd18TdUXAG4Zdr7jDai"),
      ],
    },
  };
}
function stubJupiter(reverse = response(true)) {
  const rpc = globalThis.fetch;
  const queries: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof input !== "string" || !input.startsWith(configured.JUPITER_SWAP_API_URL))
      return rpc(input, init);
    const url = new URL(input);
    expect(url.pathname).toBe("/swap/v2/build");
    queries.push(url.searchParams);
    return Response.json(url.searchParams.get("inputMint") === usdc ? reverse : response(false));
  });
  return queries;
}

describe("USDT-funded USDC deposits", () => {
  const rpc = installClusterRpcStub();
  afterEach(() => vi.unstubAllGlobals());
  it("snapshots after setup and refunds only after the vault with an on-chain cap", async () => {
    const queries = stubJupiter();
    const build = createDepositSwapBuilder(configured, createVaultDeadline(), request, "size");
    const leg = await build(true);
    expect(leg.refund?.depositAmount).toBe("998.832007");
    expect(queries).toHaveLength(2);
    expect(
      queries.every((q) => q.get("dexes") === "Whirlpool" && q.get("instructionVersion") === "V2")
    ).toBe(true);
    expect(queries.find((q) => q.get("inputMint") === usdc)?.get("amount")).toBe("200003");
    expect(rpc.calls).toHaveLength(0);
    const plan = bindSwapDeposit(
      {
        cluster: "mainnet-beta",
        assetIdentity: { depositTokenMint: usdc, shareMint: "share" },
        instructions: [{ programAddress: "vault", accounts: [], data: "" }],
        lookupTables: [],
      },
      leg,
      "test",
      true
    );
    expect(plan.instructions.map((i) => i.programAddress)).toEqual([
      ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      LIGHTHOUSE,
      JUPITER,
      JUPITER,
      "vault",
      LIGHTHOUSE,
      JUPITER,
      LIGHTHOUSE,
      expect.any(String),
    ]);
    const data = (i: number) => Buffer.from(plan.instructions[i].data, "base64");
    expect(data(1).toString("hex")).toBe("090402000000000000000000");
    expect(data(2).toString("hex")).toBe("e455b9704e4f4d02");
    expect(data(5).readBigUInt64LE(3)).toBe(200003n);
    expect(data(5)[11]).toBe(5);
    expect(data(6).toString("hex")).toBe(
      "96564774a75d0e680100000011016400010100000000000000000000"
    );
    expect(plan.instructions[6].accounts[7].address).toBe(plan.instructions[2].accounts[0].address);
    expect(plan.instructions[6].accounts.slice(2, 4).map((a) => a.address)).toEqual([
      usdcAta,
      usdtAta,
    ]);
    expect(plan.instructions[7]).toEqual(plan.instructions[1]);
  });
  it("shares one balance read and reverse quote across a compact retry", async () => {
    rpc.answer("getAccountInfo", { context: { slot: 1 }, value: null });
    const queries = stubJupiter();
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const build = createDepositSwapBuilder(configured, createVaultDeadline(), request, "prepare");
      await build(false);
      await build(true);
    });
    expect(queries.filter((q) => q.get("inputMint") === usdc)).toHaveLength(1);
    expect(queries.filter((q) => q.get("inputMint") === usdt).map((q) => q.get("dexes"))).toEqual([
      null,
      "Whirlpool",
    ]);
    expect(rpc.calls.filter((c) => c.method === "getAccountInfo")).toHaveLength(1);
  });
  it("refuses to refund when the opening account has a different owner program", async () => {
    rpc.answer("getAccountInfo", {
      context: { slot: 1 },
      value: {
        data: ["", "base64"],
        executable: false,
        lamports: 1,
        owner: "11111111111111111111111111111111",
        rentEpoch: 0,
        space: 0,
      },
    });
    stubJupiter();
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const build = createDepositSwapBuilder(configured, createVaultDeadline(), request, "prepare");
      await expect(build(true)).rejects.toThrow("No atomic USDT refund");
    });
  });

  it.each([10, 13, 15, 17, 21])(
    "rejects a substituted refund account at index %i",
    async (index) => {
      const reverse = response(true);
      reverse.swapInstruction.accounts[index].pubkey = usdc;
      stubJupiter(reverse);
      const build = createDepositSwapBuilder(configured, createVaultDeadline(), request, "size");
      await expect(build(true)).rejects.toThrow("No atomic USDT refund");
    }
  );
  it("refuses to translate a route in the wrong direction", async () => {
    const reverse = response(true);
    const data = Buffer.from(reverse.swapInstruction.data, "base64");
    data[35] = 0; // Whirlpool aToB = false
    reverse.swapInstruction.data = data.toString("base64");
    stubJupiter(reverse);
    await expect(
      createDepositSwapBuilder(configured, createVaultDeadline(), request, "size")(true)
    ).rejects.toThrow("No atomic USDT refund");
  });
});

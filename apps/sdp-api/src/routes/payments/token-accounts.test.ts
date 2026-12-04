import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { type Address, createNoopSigner } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  findAssociatedTokenPda,
  getTransferCheckedInstructionDataDecoder,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  installClusterRpcResponder,
  type JsonRpcResult,
  systemAccountInfoResult,
  tokenAccountsByOwnerResult,
} from "@/test/helpers/cluster-rpc";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import {
  associatedTokenAddress,
  respondMintAccounts,
  type StubTokenAccountData,
  scaledUiAmountConfig,
} from "@/test/helpers/token-mints";
import {
  buildSplTransferInstructions,
  getSplTokenAccountAddresses,
  getSplTokenBalances,
  resolveSourceTokenAccount,
  resolveSourceTokenAccountOrAta,
  resolveTokenLabel,
  withIssuedTokenLabels,
} from "./token-accounts";

/** Leaves out the client's one-time genesis probe, which only the first read of a run makes. */
const isChainRead = (request: { method: string }) => request.method !== "getGenesisHash";
const chainReads = (requests: readonly { method: string }[]) =>
  requests.filter(isChainRead).map((request) => request.method);

describe("resolveTokenLabel", () => {
  it("uses the issued token symbol for a known mint", () => {
    const mint = "HZWQBKZW8HXMN6BF2YFZNRHT3C2IXXZPKCFU7UBEDKTR";
    const labels = new Map([[mint, "MINT"]]);

    expect(resolveTokenLabel(mint, labels)).toBe("MINT");
  });

  it("falls back to the well-known token symbol", () => {
    expect(resolveTokenLabel(WELL_KNOWN_TOKENS.USDC.mints.devnet.address)).toBe("USDC");
  });

  it("falls back to the mint address when no symbol is known", () => {
    const mint = "UnknownMint1111111111111111111111111111111111";

    expect(resolveTokenLabel(mint)).toBe(mint);
  });
});

describe("withIssuedTokenLabels", () => {
  it("renames only the balances whose mint the organization issued", () => {
    const issued = "IssuedMint111111111111111111111111111111111";
    const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
    const balances = [
      { token: issued, mint: issued, amount: "1" },
      { token: "USDC", mint: usdc, amount: "2" },
    ];

    expect(withIssuedTokenLabels(balances, new Map([[issued, " ISS "]]))).toEqual([
      { token: "ISS", mint: issued, amount: "1" },
      { token: "USDC", mint: usdc, amount: "2" },
    ]);
  });
});

describe("getSplTokenBalances", () => {
  it("asks both token programs before either answers", async () => {
    const asked: string[] = [];
    const answers: Array<() => void> = [];
    const rpc = {
      getTokenAccountsByOwner: (_owner: Address, { programId }: { programId: string }) => ({
        send: () =>
          new Promise((resolve) => {
            asked.push(programId);
            answers.push(() => resolve({ value: [] }));
          }),
      }),
    } as unknown as SolanaRpc;

    const balances = getSplTokenBalances(rpc, "Owner111" as Address);
    await Promise.resolve();

    expect(asked).toEqual([SPL_TOKEN_PROGRAMS["spl-token"], SPL_TOKEN_PROGRAMS["token-2022"]]);
    for (const answer of answers) answer();
    await expect(balances).resolves.toEqual([]);
  });
});

describe("buildSplTransferInstructions", () => {
  const rpc = installClusterRpcResponder();

  it.each([false, true])(
    "builds exact amounts or rejects scaled mints (scaled=%s)",
    async (scaled) => {
      const mint = syntheticAddress(11);
      const authority = syntheticAddress(13);
      respondMintAccounts(rpc, {
        mints: new Map([
          [
            mint,
            {
              decimals: 6,
              extensions: scaled
                ? [
                    scaledUiAmountConfig({
                      multiplier: 2,
                      newMultiplier: 4,
                      newMultiplierEffectiveTimestamp: 1_800_000_000n,
                    }),
                  ]
                : null,
            },
          ],
        ]),
        tokenAccounts: new Map([
          [
            await associatedTokenAddress(authority, mint),
            { mint, owner: authority, amount: 9_007_199_254_740_993n },
          ],
        ]),
        clockUnixTimestamp: 1_750_000_000n,
      });

      const result = runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        buildSplTransferInstructions({
          authority: createNoopSigner(authority),
          destination: syntheticAddress(14),
          mint,
          amount: "9007199254.740993",
          ataRentPayer: syntheticAddress(15),
        })
      );

      if (scaled) {
        await expect(result).rejects.toMatchObject({ code: "BAD_REQUEST", statusCode: 400 });
        return;
      }
      const { transferInstruction } = await result;
      // One read of the mint and one of the source ATA; the owner's accounts are never scanned.
      expect(chainReads(rpc.requests)).toEqual(["getAccountInfo", "getAccountInfo"]);
      expect(transferInstruction.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
      expect(transferInstruction.accounts[0]?.address).toBe(
        await associatedTokenAddress(authority, mint)
      );
      expect(
        getTransferCheckedInstructionDataDecoder().decode(transferInstruction.data)
      ).toMatchObject({ amount: 9007199254740993n, decimals: 6 });
    }
  );
});

describe("resolveSourceTokenAccount", () => {
  const rpc = installClusterRpcResponder();
  const owner = syntheticAddress(31);
  const mint = syntheticAddress(32);
  const token2022Mint = { decimals: 6, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS };
  const legacyMint = { decimals: 6, tokenProgram: TOKEN_PROGRAM_ADDRESS };
  const resolve = (paymentMint: { decimals: number; tokenProgram: Address }) =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      resolveSourceTokenAccount(owner, mint, paymentMint)
    );
  const holding = (tokenAccounts: ReadonlyMap<string, StubTokenAccountData>) =>
    respondMintAccounts(rpc, { mints: new Map(), tokenAccounts, clockUnixTimestamp: 1n });

  it("reads only the owner's ATA, in one getAccountInfo", async () => {
    const ata = await associatedTokenAddress(owner, mint);
    holding(new Map([[ata, { mint, owner, amount: 5_000_000n }]]));

    await expect(resolve(token2022Mint)).resolves.toEqual({
      tokenAccount: ata,
      decimals: 6,
      amount: 5_000_000n,
      frozen: false,
    });
    expect(rpc.requests.filter(isChainRead)).toEqual([
      expect.objectContaining({ method: "getAccountInfo", params: [ata, expect.anything()] }),
    ]);
  });

  it("derives the ATA with the mint's token program", async () => {
    const legacyAta = await associatedTokenAddress(owner, mint, TOKEN_PROGRAM_ADDRESS);
    const token2022Ata = await associatedTokenAddress(owner, mint, TOKEN_2022_PROGRAM_ADDRESS);
    expect(legacyAta).not.toBe(token2022Ata);
    holding(
      new Map([
        [legacyAta, { tokenProgram: TOKEN_PROGRAM_ADDRESS, mint, owner, amount: 1n }],
        [token2022Ata, { mint, owner, amount: 2n }],
      ])
    );

    await expect(resolve(legacyMint)).resolves.toMatchObject({
      tokenAccount: legacyAta,
      amount: 1n,
    });
    await expect(resolve(token2022Mint)).resolves.toMatchObject({
      tokenAccount: token2022Ata,
      amount: 2n,
    });
  });

  it("refuses a wallet with no ATA, whatever other token accounts it holds", async () => {
    // Only a token account at some other address holds the mint.
    holding(new Map([[syntheticAddress(33), { mint, owner, amount: 9_000_000n }]]));

    await expect(resolve(token2022Mint)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Source wallet has no associated token account for this mint",
    });
    expect(chainReads(rpc.requests)).toEqual(["getAccountInfo"]);
  });

  it("reports a frozen ATA as frozen", async () => {
    const ata = await associatedTokenAddress(owner, mint);
    holding(new Map([[ata, { mint, owner, amount: 5n, frozen: true }]]));

    await expect(resolve(token2022Mint)).resolves.toMatchObject({ frozen: true, amount: 5n });
  });

  it("refuses an account another program owns at the ATA address", async () => {
    rpc.answer("getAccountInfo", {
      context: { slot: 1 },
      value: {
        data: ["", "base64"],
        executable: false,
        lamports: 2_039_280,
        owner: syntheticAddress(34),
        rentEpoch: 0,
        space: 165,
      },
    });

    await expect(resolve(token2022Mint)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The source wallet's token account address holds an account another program owns",
    });
  });

  it("refuses a legacy ATA whose owner was reassigned", async () => {
    const ata = await associatedTokenAddress(owner, mint, TOKEN_PROGRAM_ADDRESS);
    holding(
      new Map([
        [
          ata,
          { tokenProgram: TOKEN_PROGRAM_ADDRESS, mint, owner: syntheticAddress(35), amount: 5n },
        ],
      ])
    );

    await expect(resolve(legacyMint)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("getSplTokenBalances and getSplTokenAccountAddresses", () => {
  const clusterRpc = installClusterRpcResponder();

  it("count only the owner's ATA for each mint", async () => {
    const owner = syntheticAddress(41);
    const usdc = syntheticAddress(42);
    const custom = syntheticAddress(43);
    const usdcAta = await associatedTokenAddress(owner, usdc, TOKEN_PROGRAM_ADDRESS);
    const customAta = await associatedTokenAddress(owner, custom, TOKEN_2022_PROGRAM_ADDRESS);
    const account = (pubkey: string, mint: string, amount: string) => ({
      pubkey,
      mint,
      amount,
      decimals: 6,
      uiAmountString: amount,
      state: "initialized" as const,
    });
    const byProgram = new Map<string, JsonRpcResult>([
      [
        SPL_TOKEN_PROGRAMS["spl-token"],
        tokenAccountsByOwnerResult(1, [
          account(usdcAta, usdc, "5"),
          // Another token account for the same mint: neither counted nor listed.
          account(syntheticAddress(44), usdc, "7"),
        ]),
      ],
      [
        SPL_TOKEN_PROGRAMS["token-2022"],
        tokenAccountsByOwnerResult(1, [
          account(customAta, custom, "3"),
          // A token account holding a mint the owner has no ATA for.
          account(syntheticAddress(45), syntheticAddress(46), "9"),
        ]),
      ],
    ]);
    clusterRpc.respond("getTokenAccountsByOwner", (request) => {
      const { programId } = z.object({ programId: z.string() }).parse(request.params[1]);
      const result = byProgram.get(programId);
      if (result === undefined) throw new Error(`No accounts stubbed for program ${programId}`);
      return { result };
    });

    await runInClusterScope({ projectId: null, environment: "sandbox" }, async () => {
      const rpc = createClusterRpc();
      const balances = await getSplTokenBalances(rpc, owner);
      expect(new Map(balances.map((balance) => [balance.mint, balance.amount]))).toEqual(
        new Map([
          [usdc, "5"],
          [custom, "3"],
        ])
      );
      await expect(getSplTokenAccountAddresses(rpc, owner)).resolves.toEqual([usdcAta, customAta]);
    });
  });
});

describe("resolveSourceTokenAccountOrAta", () => {
  const rpc = installClusterRpcResponder();
  const owner = syntheticAddress(21);
  const mint = syntheticAddress(22);
  const paymentMint = {
    decimals: 6,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    toBaseUnits: () => 0n,
  };
  const accountOwnedBy = (programOwner: Address) => ({
    context: { slot: 1 },
    value: {
      data: ["", "base64"],
      executable: false,
      lamports: 2_039_280,
      owner: programOwner,
      rentEpoch: 0,
      space: 165,
    },
  });
  const resolve = () =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      resolveSourceTokenAccountOrAta(owner, mint, paymentMint)
    );

  it("finds the token account the mint's token program owns at the ATA address, in one read", async () => {
    const ata = await associatedTokenAddress(owner, mint);
    respondMintAccounts(rpc, {
      mints: new Map(),
      tokenAccounts: new Map([[ata, { mint, owner, amount: 5n }]]),
      clockUnixTimestamp: 1n,
    });
    await expect(resolve()).resolves.toEqual({ tokenAccount: ata, decimals: 6, exists: true });
    expect(chainReads(rpc.requests)).toEqual(["getAccountInfo"]);
  });

  it("treats no account and a system-owned dust account as no token account", async () => {
    const [ata] = await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    });
    rpc.answer("getAccountInfo", { context: { slot: 1 }, value: null });
    await expect(resolve()).resolves.toEqual({ tokenAccount: ata, decimals: 6, exists: false });
    rpc.answer("getAccountInfo", systemAccountInfoResult(1, 1));
    await expect(resolve()).resolves.toMatchObject({ exists: false });
  });

  it("refuses an account another program owns at the ATA address", async () => {
    rpc.answer("getAccountInfo", accountOwnedBy(syntheticAddress(23)));
    await expect(resolve()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses a token account at the ATA address that another owner holds", async () => {
    const ata = await associatedTokenAddress(owner, mint);
    respondMintAccounts(rpc, {
      mints: new Map(),
      tokenAccounts: new Map([[ata, { mint, owner: syntheticAddress(24), amount: 5n }]]),
      clockUnixTimestamp: 1n,
    });
    await expect(resolve()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

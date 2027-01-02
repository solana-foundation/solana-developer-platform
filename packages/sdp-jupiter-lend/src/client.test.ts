import { lendingPda } from "@jup-ag/lend";
import { readStamp, withReadFloor } from "@sdp/rpc/read-context";
import { isTransientRpcError } from "@sdp/rpc/transient";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_MARKETS,
  JUPITER_LEND_USDT,
} from "@sdp/types/jupiter-lend-programs";
import {
  type AccountInfo,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  getDepositContext: vi.fn(),
  getWithdrawContext: vi.fn(),
  getLendingTokenDetails: vi.fn(),
  getOrCreateATAInstruction: vi.fn(),
  getLendingProgram: vi.fn(),
  getLiquidityProgramId: vi.fn(),
  fetchReserve: vi.fn(),
  fetchSupply: vi.fn(),
  depositWithMinAmountOut: vi.fn(),
  redeemWithMinAmountOut: vi.fn(),
}));

vi.mock("@jup-ag/lend/earn", () => sdk);

const { JupiterLendVaultDirectClient } = await import("./client");
const { JUPITER_LEND_SHARED_READ_JOIN_WINDOW_MS } = await import("./rpc");

describe("JupiterLendVaultDirectClient", () => {
  const market = JUPITER_LEND_USDT;
  const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const owner = new PublicKey("11111111111111111111111111111112");
  const rentPayer = new PublicKey("11111111111111111111111111111113");
  const shareMint = new PublicKey(market.shareMint);
  const assetMint = new PublicKey(market.assetMint);
  const shareAta = new PublicKey("11111111111111111111111111111114");
  const runtime = { environment: "production" as const, env: {} };
  const ownerShareAta = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), shareMint.toBuffer()],
    ATA_PROGRAM
  )[0];

  function shareAccount(
    amount: bigint,
    layout: {
      program?: PublicKey;
      size?: number;
      mint?: PublicKey;
      holder?: PublicKey;
      state?: number;
    } = {}
  ): AccountInfo<Buffer> {
    const data = Buffer.alloc(layout.size ?? 165);
    (layout.mint ?? shareMint).toBuffer().copy(data, 0);
    (layout.holder ?? owner).toBuffer().copy(data, 32);
    if (data.length >= 72) data.writeBigUInt64LE(amount, 64);
    if (data.length > 108) data.writeUInt8(layout.state ?? 1, 108);
    return { executable: false, owner: layout.program ?? TOKEN_PROGRAM, lamports: 2_039_280, data };
  }

  function accountAnswer(value: AccountInfo<Buffer> | null) {
    return { context: { slot: 3 }, value };
  }

  function liquidityResponse(withdrawable: string) {
    return new Response(
      JSON.stringify([
        {
          address: market.shareMint,
          assetAddress: market.assetMint,
          decimals: market.decimals,
          liquiditySupplyData: { withdrawable },
        },
      ]),
      { status: 200 }
    );
  }

  function mockJupiterLiquidity(withdrawable = "100000000") {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => liquidityResponse(withdrawable))
    );
  }

  function mockRates(assetsPerShare: number, sharesPerAsset: number) {
    sdk.getLendingTokenDetails.mockResolvedValue({
      address: shareMint,
      asset: assetMint,
      decimals: market.decimals,
      convertToAssets: new BN(assetsPerShare),
      convertToShares: new BN(sharesPerAsset),
    });
  }

  function instruction(programId: PublicKey, payer = owner) {
    return new TransactionInstruction({
      programId,
      keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    });
  }

  function client() {
    return new JupiterLendVaultDirectClient(
      vi.fn().mockResolvedValue("http://rpc.example.invalid"),
      async (_label, operation) => operation(() => undefined)
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockJupiterLiquidity();
    vi.spyOn(Connection.prototype, "getAccountInfoAndContext").mockResolvedValue(
      accountAnswer(shareAccount(4_500_000n))
    );
    vi.spyOn(Connection.prototype, "getTokenAccountBalance");
    const depositContext = {
      fTokenMint: shareMint,
      recipientTokenAccount: shareAta,
    };
    const withdrawContext = {
      fTokenMint: shareMint,
      recipientTokenAccount: shareAta,
    };
    sdk.getDepositContext.mockResolvedValue(depositContext);
    sdk.getWithdrawContext.mockResolvedValue(withdrawContext);
    mockRates(1_052_631, 950_000);
    sdk.getOrCreateATAInstruction.mockResolvedValue([instruction(ATA_PROGRAM)]);
    sdk.depositWithMinAmountOut.mockImplementation(() => ({
      accounts: vi.fn(() => ({
        instruction: vi
          .fn()
          .mockResolvedValue(
            instruction(new PublicKey(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"] as string))
          ),
      })),
    }));
    sdk.redeemWithMinAmountOut.mockImplementation(() => ({
      accounts: vi.fn(() => ({
        instruction: vi
          .fn()
          .mockResolvedValue(
            instruction(new PublicKey(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"] as string))
          ),
      })),
    }));
    sdk.fetchReserve.mockResolvedValue({
      mint: assetMint,
      supplyExchangePrice: new BN("1000000000000"),
      totalSupplyWithInterest: new BN(1),
      totalSupplyInterestFree: new BN(0),
    });
    sdk.fetchSupply.mockResolvedValue({
      mint: assetMint,
      protocol: lendingPda.getLending(assetMint, "main"),
      withInterest: 1,
    });
    sdk.getLendingProgram.mockReturnValue({
      account: {
        tokenReserve: { fetch: sdk.fetchReserve },
        userSupplyPosition: { fetch: sdk.fetchSupply },
      },
      methods: {
        depositWithMinAmountOut: sdk.depositWithMinAmountOut,
        redeemWithMinAmountOut: sdk.redeemWithMinAmountOut,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("vault operations", () => {
    it("refuses a deposit quote when the reserve or supply position no longer matches", async () => {
      const request = { providerReference: market.assetMint, amount: "1" };
      sdk.fetchReserve.mockResolvedValueOnce({ mint: owner, supplyExchangePrice: new BN(1) });
      await expect(client().quoteVaultDeposit(runtime, request)).rejects.toMatchObject({
        code: "PROGRAM_MISMATCH",
      });
      sdk.fetchSupply.mockResolvedValueOnce({
        mint: assetMint,
        protocol: lendingPda.getLending(assetMint, "main"),
        withInterest: 0,
      });
      await expect(client().quoteVaultDeposit(runtime, request)).rejects.toMatchObject({
        code: "PROGRAM_MISMATCH",
      });
    });

    it.each([
      "0.000009",
      "1152921504606.846976",
      "9223372036854.775807",
      "9223372036854.775808",
      "18446744073709.551615",
    ])("refuses an out-of-range deposit of %s before quoting or building", async (amount) => {
      const request = { providerReference: market.assetMint, amount };
      const code = amount === "0.000009" ? "INVALID_AMOUNT" : "DEPOSIT_LIMIT_EXCEEDED";
      const message =
        amount === "0.000009"
          ? "Deposit at least 0.00001 USDT."
          : "This exceeds Jupiter Lend's deposit limit.";
      await expect(client().quoteVaultDeposit(runtime, request)).rejects.toMatchObject({
        code,
        message,
      });
      await expect(
        client().buildVaultDeposit(runtime, {
          ...request,
          owner: owner.toBase58(),
          minSharesOut: "0.000001",
        })
      ).rejects.toMatchObject({ code, message });
      expect(sdk.getLendingTokenDetails).not.toHaveBeenCalled();
      expect(sdk.getDepositContext).not.toHaveBeenCalled();
    });

    it.each(["0.00001", "1152921504606.846974"])(
      "accepts the exact deposit boundary of %s with one atom already supplied",
      async (amount) => {
        const request = { providerReference: market.assetMint, amount };
        await expect(client().quoteVaultDeposit(runtime, request)).resolves.toMatchObject({
          blockingIssues: [],
        });
        await expect(
          client().buildVaultDeposit(runtime, {
            ...request,
            owner: owner.toBase58(),
            minSharesOut: "0.000001",
          })
        ).resolves.toMatchObject({ accepted: { amount } });
      }
    );

    it("checks total scaled supply before rounding the credited assets", async () => {
      // Price 1.1 and existing raw supply 1. A deposit of 10 adds 9 raw
      // units worth 11 atoms including the existing supply. Raising the price
      // by one trillionth exceeds the cap by a fraction of an atom.
      const request = { providerReference: market.assetMint, amount: "0.00001" };
      const reserve = {
        mint: assetMint,
        supplyExchangePrice: new BN("1100000000000"),
        totalSupplyWithInterest: new BN(1),
        totalSupplyInterestFree: new BN("1152921504606846964"),
      };
      sdk.fetchReserve.mockResolvedValueOnce(reserve);
      await expect(client().quoteVaultDeposit(runtime, request)).resolves.toMatchObject({
        blockingIssues: [],
      });
      sdk.fetchReserve.mockResolvedValueOnce({
        ...reserve,
        supplyExchangePrice: reserve.supplyExchangePrice.addn(1),
      });
      await expect(client().quoteVaultDeposit(runtime, request)).rejects.toMatchObject({
        code: "DEPOSIT_LIMIT_EXCEEDED",
        message: "This deposit would exceed Jupiter Lend's USDT supply limit.",
      });
    });

    it("never encodes an exact share input as Jupiter's redeem-all sentinel", async () => {
      const request = { providerReference: market.assetMint, shares: "18446744073709.551615" };
      await expect(client().quoteVaultWithdrawal(runtime, request)).rejects.toMatchObject({
        code: "INVALID_AMOUNT",
      });
      await expect(
        client().buildVaultWithdrawal(runtime, {
          ...request,
          owner: owner.toBase58(),
          minAmountOut: "1",
        })
      ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
      expect(sdk.getLendingTokenDetails).not.toHaveBeenCalled();
      expect(sdk.getWithdrawContext).not.toHaveBeenCalled();
    });

    it("applies the liquidity program's bounds to payouts in the underlying token", async () => {
      const quote = (shares: string) =>
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares,
        });
      await expect(quote("0.000009")).rejects.toMatchObject({
        code: "INVALID_AMOUNT",
        message: "The minimum payout is 0.00001 USDT.",
      });
      await expect(quote("0.00001")).resolves.toMatchObject({
        assetsOut: "0.00001",
        minimumRemainingShares: "0.00001",
        blockingIssues: [],
      });
      await expect(quote("9000000000000")).rejects.toMatchObject({
        code: "INVALID_AMOUNT",
        message: "This exceeds Jupiter Lend's withdrawal limit.",
      });
    });

    it("allows a possible exit but warns when the same remainder could pay too little", async () => {
      // Both 1.1111110 and 1.1111112 yield these rates. Nine share atoms
      // pay nine underlying atoms at the first price and ten at the second.
      mockRates(1_111_111, 900_000);
      const quote = (shares: string) =>
        client().quoteVaultWithdrawal(runtime, { providerReference: market.assetMint, shares });
      await expect(quote("0.000008")).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
      await expect(quote("0.000009")).resolves.toMatchObject({
        assetsOut: "0.000009",
        minimumRemainingShares: "0.00001",
        blockingIssues: [],
      });
    });

    it.each([
      // At the displayed 1.25, eight atoms appear sufficient. The live
      // price could be 1.2499995, where the program pays only nine.
      [1_250_000, 800_000, "0.000009"],
      [1_250_001, 799_999, "0.000008"],
    ] as const)(
      "sizes the remainder at the lowest compatible price for %i and %i",
      async (assets, shares, minimum) => {
        mockRates(assets, shares);
        await expect(
          client().quoteVaultWithdrawal(runtime, {
            providerReference: market.assetMint,
            shares: "1",
          })
        ).resolves.toMatchObject({ minimumRemainingShares: minimum, blockingIssues: [] });
      }
    );

    it("fits a floored payout at the liquidity limit and rejects one atom more", async () => {
      mockJupiterLiquidity("10");
      const quote = (shares: string) =>
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares,
        });
      await expect(quote("0.00001")).resolves.toMatchObject({
        assetsOut: "0.00001",
        blockingIssues: [],
      });
      const blocked = await quote("0.000011");
      expect(blocked).toMatchObject({
        blockingIssues: [{ code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY" }],
      });
      expect(blocked.providerFee).toBeUndefined();
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toMatchObject([{ withdrawableShares: "0.00001" }]);
    });

    it("requires liquidity for the highest possible payout and quotes Max consistently", async () => {
      // 1.0526314 and its reciprocal round to the fixture's SDK rates.
      // For 4.5 shares, the program pays 4.736841 despite a 4.736839 quote.
      const quote = (shares: string) =>
        client().quoteVaultWithdrawal(runtime, { providerReference: market.assetMint, shares });
      mockJupiterLiquidity("4736840");
      await expect(quote("4.5")).resolves.toMatchObject({
        assetsOut: "4.736839",
        blockingIssues: [
          {
            code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY",
            message:
              "Rounding could push the payout above the available 4.73684 USDT. Try a smaller amount.",
          },
        ],
      });
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toMatchObject([{ withdrawableShares: "4.499999" }]);
      await expect(quote("4.499999")).resolves.toMatchObject({ blockingIssues: [] });
      mockJupiterLiquidity("4736841");
      await expect(quote("4.5")).resolves.toMatchObject({ blockingIssues: [] });
    });

    it("uses the SDK's reciprocal to avoid reserving an impossible extra atom", async () => {
      mockRates(1_073_102, 931_878);
      // The forward rate alone allows 21.462049 for 20 shares. The reciprocal
      // narrows the highest compatible exchange price to 1.073102419577.
      mockJupiterLiquidity("21462048");
      const request = { providerReference: market.assetMint, shares: "20" };
      await expect(client().quoteVaultWithdrawal(runtime, request)).resolves.toMatchObject({
        blockingIssues: [],
      });
      mockJupiterLiquidity("21462047");
      await expect(client().quoteVaultWithdrawal(runtime, request)).resolves.toMatchObject({
        blockingIssues: [{ code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY" }],
      });
    });

    it("never displays a payout above what both rounded rates permit", async () => {
      // An exchange price of 1.00010051 rounds up to 1.000101, but its
      // inverse rules out paying the 20.00202 that rate alone predicts.
      mockRates(1_000_101, 999_900);
      mockJupiterLiquidity("20002010");
      await expect(
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "20",
        })
      ).resolves.toMatchObject({ assetsOut: "20.00201", blockingIssues: [] });
    });

    it("rejects rates that cannot come from the same Jupiter price", async () => {
      mockRates(1_100_000, 950_000);
      await expect(
        client().quoteVaultWithdrawal(runtime, { providerReference: market.assetMint, shares: "1" })
      ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
    });

    it("shows nothing withdrawable when market liquidity cannot cover the minimum", async () => {
      mockJupiterLiquidity("9");
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toMatchObject([{ withdrawableShares: "0" }]);
      await expect(
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "1",
        })
      ).resolves.toMatchObject({
        blockingIssues: [
          { message: "Jupiter Lend can't pay out USDT right now. Try again later." },
        ],
      });
    });

    it("hides Max if the liquidity cap leaves only a sub-minimum payout", async () => {
      mockJupiterLiquidity("10");
      mockRates(1_100_000, 909_091);
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toMatchObject([{ shares: "4.5", tokenValue: "4.95", withdrawableShares: "0" }]);
    });

    it("builds a canonical deposit plan and rewrites ATA rent to the supplied payer", async () => {
      const plan = await client().buildVaultDeposit(runtime, {
        providerReference: market.assetMint,
        owner: owner.toBase58(),
        rentPayer: rentPayer.toBase58(),
        amount: "5.250000",
        minSharesOut: "4.98",
      });

      expect(plan.assetIdentity).toEqual({
        depositTokenMint: market.assetMint,
        shareMint: market.shareMint,
      });
      expect(plan.accepted).toEqual({ amount: "5.25", minSharesOut: "4.98" });
      expect(plan.createsShareAccount).toBe(true);
      expect(plan.instructions[0]?.accounts[0]).toEqual({ address: rentPayer.toBase58(), role: 3 });
      expect(sdk.depositWithMinAmountOut).toHaveBeenCalledWith(
        new BN(5_250_000),
        new BN(4_980_000)
      );
    });

    it("builds redeem-by-shares and reports the exact accepted quantity", async () => {
      const plan = await client().buildVaultWithdrawal(runtime, {
        providerReference: market.assetMint,
        owner: owner.toBase58(),
        shares: "4.5",
        minAmountOut: "4.7",
      });
      expect(plan.accepted).toEqual({ shares: "4.5", minAmountOut: "4.7" });
      expect(sdk.redeemWithMinAmountOut).toHaveBeenCalledWith(new BN(4_500_000), new BN(4_700_000));
    });

    it("redeems with a zero floor and accepts none when the caller names no minimum", async () => {
      const plan = await client().buildVaultWithdrawal(runtime, {
        providerReference: market.assetMint,
        owner: owner.toBase58(),
        shares: "4.5",
      });
      expect(plan.accepted).toEqual({ shares: "4.5" });
      expect(sdk.redeemWithMinAmountOut).toHaveBeenCalledWith(new BN(4_500_000), new BN(0));
    });

    it("quotes live deposit and withdrawal rates in token units", async () => {
      await expect(
        client().quoteVaultDeposit(runtime, {
          providerReference: market.assetMint,
          amount: "5",
        })
      ).resolves.toEqual({
        sharesOut: "4.75",
        shareDecimals: 6,
        providerFee: "0",
        blockingIssues: [],
      });
      await expect(
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "4.5",
        })
      ).resolves.toEqual({
        assetsOut: "4.736839",
        assetDecimals: 6,
        providerFee: "0",
        minimumRemainingShares: "0.00001",
        blockingIssues: [],
      });
    });

    it("reads receipt shares and their current asset value", async () => {
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toEqual([
        {
          providerReference: market.assetMint,
          owner: owner.toBase58(),
          cluster: "mainnet-beta",
          shares: "4.5",
          withdrawableShares: "4.5",
          tokenValue: "4.736839",
          tokenMint: market.assetMint,
          shareMint: market.shareMint,
        },
      ]);
    });

    it("caps immediately withdrawable shares by the selected market's liquidity", async () => {
      // 2.105262 USDT / 1.052631 USDT per share = 2 shares, rounded down.
      mockJupiterLiquidity("2105262");
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toEqual([expect.objectContaining({ shares: "4.5", withdrawableShares: "2" })]);
    });

    it("reads the share balance from the account's own bytes in one RPC call", async () => {
      await client().readVaultPositions(runtime, {
        owner: owner.toBase58(),
        providerReferences: [market.assetMint],
      });
      expect(
        vi
          .mocked(Connection.prototype.getAccountInfoAndContext)
          .mock.calls.map(([account]) => account.toBase58())
      ).toEqual([ownerShareAta.toBase58()]);
      expect(Connection.prototype.getTokenAccountBalance).not.toHaveBeenCalled();
      expect(sdk.getWithdrawContext).not.toHaveBeenCalled();
    });

    it("returns zero only when the receipt account is confirmed missing", async () => {
      vi.mocked(Connection.prototype.getAccountInfoAndContext).mockResolvedValueOnce(
        accountAnswer(null)
      );
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toEqual([
        expect.objectContaining({ shares: "0", withdrawableShares: "0", tokenValue: "0" }),
      ]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it("reads a frozen receipt account's balance", async () => {
      vi.mocked(Connection.prototype.getAccountInfoAndContext).mockResolvedValueOnce(
        accountAnswer(shareAccount(18_446_744_073_709_551_615n, { state: 2 }))
      );
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toEqual([expect.objectContaining({ shares: "18446744073709.551615" })]);
    });

    it("reads an ATA whose token owner was reassigned, as getTokenAccountBalance does", async () => {
      vi.mocked(Connection.prototype.getAccountInfoAndContext).mockResolvedValueOnce(
        accountAnswer(shareAccount(2_000_000_000n, { holder: rentPayer }))
      );
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
      ).resolves.toEqual([
        expect.objectContaining({
          owner: owner.toBase58(),
          shares: "2000",
          withdrawableShares: "95.000008",
          tokenValue: "2105.262",
        }),
      ]);
    });

    it("reports an overloaded endpoint's failed share read as unavailable and transient", async () => {
      vi.mocked(Connection.prototype.getAccountInfoAndContext).mockRestore();
      vi.stubGlobal("fetch", async () => new Response("overloaded", { status: 503 }));
      const failure: unknown = await client()
        .readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint],
        })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "VAULT_UNREADABLE" });

      const causes: Error[] = [];
      for (let cause = failure; cause instanceof Error; cause = cause.cause) causes.push(cause);
      expect(causes.some(isTransientRpcError)).toBe(true);
    });

    it.each([
      ["program", { program: assetMint }],
      ["program (lamports sent to the address)", { program: SystemProgram.programId, size: 0 }],
      ["size", { size: 82 }],
      ["mint", { mint: assetMint }],
      ["uninitialized state", { state: 0 }],
      ["unknown state", { state: 3 }],
    ])(
      "refuses a share account with the wrong %s instead of reading zero",
      async (_field, layout) => {
        vi.mocked(Connection.prototype.getAccountInfoAndContext).mockResolvedValueOnce(
          accountAnswer(shareAccount(4_500_000n, layout))
        );
        await expect(
          client().readVaultPositions(runtime, {
            owner: owner.toBase58(),
            providerReferences: [market.assetMint],
          })
        ).rejects.toMatchObject({
          code: "VAULT_UNREADABLE",
          message: `Could not read the Jupiter Lend ${market.symbol} position`,
        });
      }
    );

    it("answers the SDK's pinned-mint reads locally and leaves the share-account read live", async () => {
      await client().buildVaultDeposit(runtime, {
        providerReference: market.assetMint,
        owner: owner.toBase58(),
        amount: "1",
        minSharesOut: "0.9",
      });
      expect(Connection.prototype.getAccountInfoAndContext).not.toHaveBeenCalled();

      const [{ connection: contextConnection }] = sdk.getDepositContext.mock.calls[0] as [
        { connection: Connection },
      ];
      const [, , ataConnection] = sdk.getOrCreateATAInstruction.mock.calls[0] as [
        PublicKey,
        PublicKey,
        Connection,
      ];
      expect(ataConnection).toBe(contextConnection);
      await expect(ataConnection.getAccountInfo(assetMint)).resolves.toMatchObject({
        owner: TOKEN_PROGRAM,
      });
      await expect(ataConnection.getAccountInfo(shareMint)).resolves.toMatchObject({
        owner: TOKEN_PROGRAM,
      });
      expect(Connection.prototype.getAccountInfoAndContext).not.toHaveBeenCalled();
      await expect(ataConnection.getAccountInfo(ownerShareAta, "confirmed")).resolves.toEqual(
        shareAccount(4_500_000n)
      );
      expect(Connection.prototype.getAccountInfoAndContext).toHaveBeenCalledTimes(1);
      expect(Connection.prototype.getAccountInfoAndContext).toHaveBeenCalledWith(
        ownerShareAta,
        "confirmed"
      );
    });

    it("shares one in-flight liquidity read between concurrent quotes, never a settled one", async () => {
      const quote = () =>
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "1",
        });
      await Promise.all([quote(), quote()]);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      await quote();
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("never lets a floored quote join a liquidity read sent before its floor", async () => {
      let releaseStale: (response: Response) => void = () => undefined;
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<Response>((resolve) => {
                releaseStale = resolve;
              })
          )
          .mockImplementation(async () => liquidityResponse("100000000"))
      );
      const quote = () =>
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "4.5",
        });
      const stale = quote();
      onTestFinished(() => releaseStale(liquidityResponse("1000000")));
      await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));

      await expect(withReadFloor(readStamp(), quote)).resolves.toMatchObject({
        blockingIssues: [],
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);

      releaseStale(liquidityResponse("1000000"));
      await expect(stale).resolves.toMatchObject({
        blockingIssues: [expect.objectContaining({ code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY" })],
      });
    });

    it("never lets a quote join a liquidity read sent a join window or more ago", async () => {
      let releaseStalled: (response: Response) => void = () => undefined;
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<Response>((resolve) => {
                releaseStalled = resolve;
              })
          )
          .mockImplementation(async () => liquidityResponse("100000000"))
      );
      const quote = () =>
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "4.5",
        });
      const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
      onTestFinished(() => clock.mockRestore());
      const stalled = quote();
      onTestFinished(() => releaseStalled(liquidityResponse("1000000")));
      await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));

      clock.mockReturnValue(10_000 + JUPITER_LEND_SHARED_READ_JOIN_WINDOW_MS);
      await expect(quote()).resolves.toMatchObject({ blockingIssues: [] });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);

      releaseStalled(liquidityResponse("1000000"));
      await expect(stalled).resolves.toMatchObject({
        blockingIssues: [expect.objectContaining({ code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY" })],
      });
    });

    it("reports a withdrawal quote blocked by current protocol liquidity", async () => {
      mockJupiterLiquidity("1000000");
      await expect(
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "4.5",
        })
      ).resolves.toEqual({
        assetsOut: "4.736839",
        assetDecimals: 6,
        blockingIssues: [
          {
            code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY",
            message: "Jupiter Lend can pay out up to 1 USDT right now.",
          },
        ],
      });
    });

    it("uses the shared unreadable-vault code when live withdrawal liquidity cannot be read", async () => {
      mockJupiterLiquidity("not-an-amount");
      await expect(
        client().quoteVaultWithdrawal(runtime, {
          providerReference: market.assetMint,
          shares: "1",
        })
      ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
    });

    it("refuses devnet and a missing deposit floor", async () => {
      const integration = client();
      await expect(
        integration.buildVaultDeposit(
          { environment: "sandbox", env: {} },
          {
            providerReference: market.assetMint,
            owner: owner.toBase58(),
            amount: "1",
            minSharesOut: "0.99",
          }
        )
      ).rejects.toMatchObject({ code: "CLUSTER_UNSUPPORTED" });
      await expect(
        integration.buildVaultDeposit(runtime, {
          providerReference: market.assetMint,
          owner: owner.toBase58(),
          amount: "1",
        })
      ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    });

    it("fails closed when the SDK derives a different receipt mint", async () => {
      sdk.getDepositContext.mockResolvedValue({
        fTokenMint: new PublicKey("11111111111111111111111111111115"),
        recipientTokenAccount: shareAta,
      });
      await expect(
        client().buildVaultDeposit(runtime, {
          providerReference: market.assetMint,
          owner: owner.toBase58(),
          amount: "1",
          minSharesOut: "0.99",
        })
      ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
      expect(sdk.depositWithMinAmountOut).not.toHaveBeenCalled();
    });

    it("fails closed when the live quote resolves to another market", async () => {
      sdk.getLendingTokenDetails.mockResolvedValue({
        address: shareMint,
        asset: owner,
        decimals: 6,
        convertToShares: new BN(1_000_000),
        convertToAssets: new BN(1_000_000),
      });
      await expect(
        client().quoteVaultDeposit(runtime, {
          providerReference: market.assetMint,
          amount: "1",
        })
      ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
    });

    it("refuses a mixed position-reference request instead of returning a partial page", async () => {
      await expect(
        client().readVaultPositions(runtime, {
          owner: owner.toBase58(),
          providerReferences: [market.assetMint, owner.toBase58()],
        })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(sdk.getWithdrawContext).not.toHaveBeenCalled();
    });

    it("serves the USDC market from its own mint and decimals", async () => {
      const usdc = JUPITER_LEND_MARKETS.find((admitted) => admitted.symbol === "USDC");
      if (!usdc) throw new Error("the USDC market is not admitted");
      sdk.getDepositContext.mockResolvedValue({
        fTokenMint: new PublicKey(usdc.shareMint),
        recipientTokenAccount: shareAta,
      });
      sdk.getLendingTokenDetails.mockResolvedValue({
        address: new PublicKey(usdc.shareMint),
        asset: new PublicKey(usdc.assetMint),
        decimals: usdc.decimals,
        convertToShares: new BN(950_000),
        convertToAssets: new BN(1_052_631),
      });
      const plan = await client().buildVaultDeposit(runtime, {
        providerReference: usdc.assetMint,
        owner: owner.toBase58(),
        amount: "2.25",
        minSharesOut: "2",
      });
      expect(plan.assetIdentity).toEqual({
        depositTokenMint: usdc.assetMint,
        shareMint: usdc.shareMint,
      });
      expect(plan.accepted).toEqual({ amount: "2.25", minSharesOut: "2" });
      // 2.25 USDC at its own 6 decimals, and the receipt mint the USDC market derives.
      expect(sdk.depositWithMinAmountOut).toHaveBeenCalledWith(
        new BN(2_250_000),
        new BN(2_000_000)
      );
      expect(plan.instructions.at(-1)?.programAddress).toBe(
        JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]
      );
    });
  });
});

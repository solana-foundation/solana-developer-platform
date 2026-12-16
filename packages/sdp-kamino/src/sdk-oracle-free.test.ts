import { type Address, address, type TransactionSigner } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { kaminoClusterConfig } from "./programs";
import {
  buildKaminoDepositPlan,
  buildKaminoWithdrawPlan,
  quoteKaminoDeposit,
  quoteKaminoWithdraw,
  readKaminoPosition,
} from "./sdk";
import { decodeKvaultWithdrawShares, isShareAtaCloseInstruction } from "./withdraw-instructions";

const VAULT = address("7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx");
const OWNER = address("11111111111111111111111111111112");
const RESERVE = address("So11111111111111111111111111111111111111112");
const DEPOSIT_MINT = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const SHARE_MINT = address("So11111111111111111111111111111111111111112");
const LENDING_MARKET = address("11111111111111111111111111111113");

type DecimalLike = {
  div(value: unknown): DecimalLike;
  mul(value: unknown): DecimalLike;
};

const mocks = vi.hoisted(() => ({
  createKaminoRpc: vi.fn(),
  fetchGlobalConfig: vi.fn(),
  fetchReserveStates: vi.fn(),
  getState: vi.fn(),
  getUserShares: vi.fn(),
  getUserSharesState: vi.fn(),
  rpc: {} as Record<string, unknown>,
  sendTokenAccounts: vi.fn(),
  stateOnlyOracles: [] as Array<{
    decimals: DecimalLike;
    readonly price: unknown;
    valid: boolean;
  }>,
}));

vi.mock("@kamino-finance/klend-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@kamino-finance/klend-sdk")>();

  class StateOnlyReserve {
    static cTokensToLiquidity(amount: DecimalLike, exchangeRate: unknown) {
      return amount.mul(exchangeRate);
    }

    readonly address: Address;
    readonly state: unknown;
    readonly tokenOraclePrice: {
      decimals: DecimalLike;
      readonly price: unknown;
      valid: boolean;
    };

    constructor(
      state: unknown,
      reserveAddress: Address,
      tokenOraclePrice: {
        decimals: DecimalLike;
        readonly price: unknown;
        valid: boolean;
      }
    ) {
      this.address = reserveAddress;
      this.state = state;
      this.tokenOraclePrice = tokenOraclePrice;
      mocks.stateOnlyOracles.push(tokenOraclePrice);
    }

    getEstimatedCollateralExchangeRate() {
      return this.tokenOraclePrice.decimals.div(6);
    }

    getFreelyAvailableLiquidityAmount() {
      return this.tokenOraclePrice.decimals.mul(1_000_000);
    }
  }

  class BoundVault {
    readonly address: Address;
    readonly programId: Address;

    constructor(_rpc: unknown, vaultAddress: Address, _state: unknown, programId: Address) {
      this.address = vaultAddress;
      this.programId = programId;
    }

    static loadWithClientAndState(client: object, vaultAddress: Address, state: object) {
      const bound = Object.assign(Object.create(actual.KaminoVault.prototype), {
        address: vaultAddress,
        client,
        getUserShares: (...args: unknown[]) => mocks.getUserShares(...args),
        programId: Reflect.get(client, "getProgramID").call(client),
        state,
      });
      Reflect.set(client, "getUserSharesState", (...args: unknown[]) =>
        mocks.getUserSharesState(...args)
      );
      return bound;
    }

    getState(...args: unknown[]) {
      return mocks.getState(...args);
    }
  }

  return {
    ...actual,
    KaminoReserve: StateOnlyReserve,
    KaminoVault: BoundVault,
    KVaultGlobalConfig: { fetch: mocks.fetchGlobalConfig },
    Reserve: { fetchMultiple: mocks.fetchReserveStates },
  };
});

vi.mock("./rpc", () => ({
  createKaminoReadRpc: mocks.createKaminoRpc,
  createKaminoRpc: mocks.createKaminoRpc,
}));

function integer(value: number) {
  return {
    gt: () => false,
    gtn: (other: number) => value > other,
    isZero: () => value === 0,
    lt: () => false,
    toNumber: () => value,
    toString: () => String(value),
  };
}

const state = {
  baseVaultAuthority: VAULT,
  firstLossCapitalFarm: "11111111111111111111111111111111",
  managementFeeBps: integer(0),
  pendingFeesSf: integer(0),
  performanceFeeBps: integer(0),
  sharesIssued: integer(1_000_000),
  sharesMint: SHARE_MINT,
  sharesMintDecimals: integer(6),
  tokenAvailable: integer(1_500_000),
  tokenMint: DEPOSIT_MINT,
  tokenMintDecimals: integer(6),
  tokenProgram: TOKEN_PROGRAM_ADDRESS,
  tokenVault: VAULT,
  vaultAllocationStrategy: [{ ctokenAllocation: integer(0), reserve: RESERVE }],
  vaultFarm: "11111111111111111111111111111111",
  withdrawalPenaltyBps: "0",
  withdrawalPenaltyLamports: "0",
};
const reserveState = {
  collateral: { mintPubkey: SHARE_MINT },
  config: { protocolTakeRatePct: 0 },
  lendingMarket: LENDING_MARKET,
  liquidity: {
    absoluteReferralRateSf: integer(0),
    mintDecimals: 6,
    mintPubkey: DEPOSIT_MINT,
    supplyVault: VAULT,
  },
};
const tokenAccounts = {
  value: [
    {
      pubkey: OWNER,
      account: { data: { parsed: { info: { tokenAmount: { amount: "1000000" } } } } },
    },
  ],
};
const owner = { address: OWNER } as TransactionSigner;
const runtime = { cluster: "devnet" as const, rpcUrl: "https://devnet.example.invalid" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stateOnlyOracles.length = 0;
  mocks.rpc = {
    getMultipleAccounts: vi.fn((keys: unknown[]) => ({
      send: async () => ({ context: { slot: 1n }, value: keys.map(() => null) }),
    })),
    getTokenAccountsByOwner: vi.fn(() => ({ send: mocks.sendTokenAccounts })),
  };
  mocks.createKaminoRpc.mockReturnValue(mocks.rpc);
  mocks.fetchGlobalConfig.mockResolvedValue({
    withdrawalPenaltyBps: "0",
    withdrawalPenaltyLamports: "0",
  });
  mocks.fetchReserveStates.mockResolvedValue([reserveState]);
  mocks.getState.mockResolvedValue(state);
  mocks.getUserShares.mockResolvedValue({ stakedShares: "0" });
  mocks.getUserSharesState.mockImplementation(() => {
    const one = mocks.stateOnlyOracles[0]?.decimals.div(6);
    if (!one) throw new Error("state-only reserve must load before the share-state read");
    return {
      ataBalance: one,
      farmBalance: one.mul(0),
      totalShares: one,
      userSharesAta: OWNER,
    };
  });
  mocks.sendTokenAccounts.mockResolvedValue(tokenAccounts);
});

describe("oracle-free Kamino SDK execution", () => {
  it("refuses a deposit quote when an allocated reserve is missing", async () => {
    mocks.fetchReserveStates.mockResolvedValue([null]);
    await expect(
      quoteKaminoDeposit(runtime, { amount: "7", vault: VAULT, slot: 123n })
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
  });

  it("counts only active reserves in the charge included in a 7 USDC deposit", async () => {
    const allocation = (reserve: Address, weight: number, cap: number) => ({
      reserve,
      ctokenAllocation: integer(0),
      targetAllocationWeight: integer(weight),
      tokenAllocationCap: integer(cap),
    });
    const vaultAllocationStrategy = [
      allocation(RESERVE, 1, 1),
      allocation(LENDING_MARKET, 1, 1),
      allocation(DEPOSIT_MINT, 0, 1),
      allocation(VAULT, 1, 0),
    ];
    mocks.getState.mockResolvedValue({
      ...state,
      sharesIssued: integer(11_791_371_108_081),
      tokenAvailable: integer(12_624_111_081_183),
      vaultAllocationStrategy,
      minDepositAmount: integer(0),
      depositCap: integer(0),
      crankFundFeePerReserve: integer(2),
      rewardInfo: {
        rewardPerSecond: integer(0),
        lastIssuanceTs: integer(0),
        rewardsAvailable: integer(0),
      },
    });
    mocks.fetchReserveStates.mockResolvedValue(vaultAllocationStrategy.map(() => reserveState));
    await expect(
      quoteKaminoDeposit(runtime, { amount: "7", vault: VAULT, slot: 123n })
    ).resolves.toEqual({
      sharesOut: "6.538246",
      shareDecimals: 6,
      providerFee: "0.000004",
      issues: [],
    });
  });

  it("executes the pinned SDK deposit builder with state-only reserves", async () => {
    const plan = await buildKaminoDepositPlan(runtime, { amount: "1", owner, vault: VAULT });

    expect(plan.accepted).toEqual({ amount: "1" });
    expect(plan.instructions.length).toBeGreaterThan(0);
    expect(mocks.stateOnlyOracles).toHaveLength(1);
    expect(mocks.stateOnlyOracles[0]?.valid).toBe(false);
  });

  /**
   * Kamino's devnet kvault build has no `deposit_with_min_shares_out`, and the
   * SDK emits exactly that for any `minSharesOut`. The refusal must land before
   * a single read: the chain's own answer (Anchor 101) would arrive only after
   * the caller had been shown a floor, and as a 400 the API can relay verbatim.
   */
  it("refuses a share floor on devnet before touching the RPC", async () => {
    await expect(
      buildKaminoDepositPlan(runtime, { amount: "1", owner, vault: VAULT, minSharesOut: "0.9" })
    ).rejects.toMatchObject({
      name: "SdpKaminoError",
      code: "DEPOSIT_REFUSED",
      message: expect.stringContaining("devnet vault program cannot enforce a share floor"),
    });
    expect(mocks.createKaminoRpc).not.toHaveBeenCalled();
    expect(mocks.getState).not.toHaveBeenCalled();
  });

  it("executes the pinned SDK withdrawal builder with state-only reserves", async () => {
    const plan = await buildKaminoWithdrawPlan(runtime, {
      owner,
      shares: "1",
      slot: 123n,
      vault: VAULT,
    });

    expect(plan.accepted).toEqual({ shares: "1" });
    expect(plan.instructions.length).toBeGreaterThan(0);
    expect(mocks.stateOnlyOracles).toHaveLength(1);
    expect(mocks.stateOnlyOracles[0]?.valid).toBe(false);
  });

  describe("withdrawal quotes against the pinned SDK's redemption instructions", () => {
    const mainnet = { cluster: "mainnet-beta" as const, rpcUrl: "https://mainnet.example.invalid" };
    const input = { shares: "4", vault: VAULT, slot: 123n };

    beforeEach(() => {
      mocks.sendTokenAccounts.mockResolvedValue({
        value: [
          {
            pubkey: OWNER,
            account: { data: { parsed: { info: { tokenAmount: { amount: "5000000" } } } } },
          },
        ],
      });
    });

    async function redemptions() {
      const { instructions } = await buildKaminoWithdrawPlan(mainnet, { ...input, owner });
      const { kvaultProgramId } = kaminoClusterConfig(mainnet.cluster);
      return instructions
        .map((ix) => decodeKvaultWithdrawShares(ix, kvaultProgramId))
        .filter((shares) => shares !== null);
    }

    it("does not quote a zero vault penalty without the global config", async () => {
      mocks.fetchGlobalConfig.mockResolvedValue(null);
      await expect(quoteKaminoWithdraw(mainnet, input)).rejects.toMatchObject({
        code: "VAULT_UNREADABLE",
      });
    });

    it("charges one fee and checks one minimum when a reserve tops up one idle atom", async () => {
      mocks.getState.mockResolvedValue({
        ...state,
        minWithdrawAmount: integer(1_000),
        sharesIssued: integer(10_000_000),
        tokenAvailable: integer(1),
        vaultAllocationStrategy: [{ ctokenAllocation: integer(9_999_999), reserve: RESERVE }],
      });
      mocks.fetchGlobalConfig.mockResolvedValue({
        withdrawalPenaltyLamports: "1000",
        withdrawalPenaltyBps: "0",
      });
      expect(await redemptions()).toEqual([4_000_000n]);
      await expect(quoteKaminoWithdraw(mainnet, input)).resolves.toEqual({
        assetsOut: "3.999",
        assetDecimals: 6,
        providerFee: "0.001",
        minimumRemainingShares: "0.002001",
        issues: [],
      });
    });

    it("rounds a percentage fee up on the floored gross amount", async () => {
      mocks.getState.mockResolvedValue({
        ...state,
        sharesIssued: integer(2_000_000),
        tokenAvailable: integer(3_000_000),
        minWithdrawAmount: integer(1_000),
        withdrawalPenaltyBps: "25",
      });
      mocks.fetchGlobalConfig.mockResolvedValue({
        withdrawalPenaltyLamports: "1",
        withdrawalPenaltyBps: "0",
      });
      await expect(quoteKaminoWithdraw(mainnet, { ...input, shares: "1.000001" })).resolves.toEqual(
        {
          assetsOut: "1.49625",
          assetDecimals: 6,
          providerFee: "0.003751",
          minimumRemainingShares: "0.00067",
          issues: [],
        }
      );
    });

    it("charges a flat fee once for each reserve redemption", async () => {
      mocks.getState.mockResolvedValue({
        ...state,
        minWithdrawAmount: integer(0),
        sharesIssued: integer(6_000_000),
        tokenAvailable: integer(0),
        vaultAllocationStrategy: [
          { ctokenAllocation: integer(3_000_000), reserve: RESERVE },
          { ctokenAllocation: integer(3_000_000), reserve: LENDING_MARKET },
        ],
        withdrawalPenaltyLamports: "1000",
      });
      mocks.fetchReserveStates.mockResolvedValue([reserveState, reserveState]);
      expect(await redemptions()).toHaveLength(2);
      await expect(quoteKaminoWithdraw(mainnet, input)).resolves.toMatchObject({
        providerFee: "0.002",
        minimumRemainingShares: "0.001001",
        issues: [],
      });
    });

    // Both plans target 1,001 atoms from the last reserve. At 1.01 the
    // retained fee raises its net from 1,000 to 1,001. At 1.02 it still
    // equals the minimum after the first instruction updates the price.
    it.each([
      {
        first: 4_038_595,
        second: 3_031_404,
        burns: [3_999_008n, 992n],
        assetsOut: "4.039595",
        providerFee: "0.000405",
        minimumRemainingShares: "0.000993",
        issues: [],
      },
      {
        first: 4_078_591,
        second: 3_061_408,
        burns: [3_999_018n, 982n],
        assetsOut: "4.07959",
        providerFee: undefined,
        minimumRemainingShares: undefined,
        issues: [{ code: "BELOW_MINIMUM_WITHDRAWAL" }],
      },
    ])(
      "reprices split withdrawals after the first burn ($first)",
      async ({ first, second, burns, assetsOut, providerFee, minimumRemainingShares, issues }) => {
        mocks.getState.mockResolvedValue({
          ...state,
          minWithdrawAmount: integer(1_000),
          sharesIssued: integer(7_000_000),
          tokenAvailable: integer(1),
          vaultAllocationStrategy: [
            { ctokenAllocation: integer(first), reserve: RESERVE },
            { ctokenAllocation: integer(second), reserve: LENDING_MARKET },
          ],
          withdrawalPenaltyBps: "1",
          withdrawalPenaltyLamports: "1",
        });
        mocks.fetchReserveStates.mockResolvedValue([reserveState, reserveState]);
        expect(await redemptions()).toEqual(burns);
        const quote = await quoteKaminoWithdraw(mainnet, input);
        expect(quote).toMatchObject({ assetsOut, issues });
        expect(quote.providerFee).toBe(providerFee);
        expect(quote.minimumRemainingShares).toBe(minimumRemainingShares);
      }
    );
  });

  it("executes pinned token-per-share math without reading an oracle price", async () => {
    await expect(
      readKaminoPosition(runtime, { owner: OWNER, slot: 123n, vault: VAULT })
    ).resolves.toMatchObject({ shares: "1", tokenValue: "1.5", withdrawableShares: "1" });

    expect(mocks.stateOnlyOracles).toHaveLength(1);
    expect(mocks.stateOnlyOracles[0]?.valid).toBe(false);
  });

  it("retains an ATA created during consolidation even with a refund hint", async () => {
    const rentPayer = { address: LENDING_MARKET } as TransactionSigner;
    const plan = await buildKaminoWithdrawPlan(runtime, {
      owner,
      shares: "1",
      slot: 123n,
      vault: VAULT,
      rentPayer,
      rentRefundTo: VAULT,
    });
    const [shareAta] = await findAssociatedTokenPda({
      owner: OWNER,
      mint: SHARE_MINT,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    expect(plan.createsShareAccount).toBe(true);
    expect(
      plan.instructions.some((instruction) => isShareAtaCloseInstruction(instruction, shareAta))
    ).toBe(false);
  });

  it("strips SDK cleanup and ignores refund hints for an existing ATA", async () => {
    const [shareAta] = await findAssociatedTokenPda({
      owner: OWNER,
      mint: SHARE_MINT,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    mocks.sendTokenAccounts.mockResolvedValue({
      value: [{ ...tokenAccounts.value[0], pubkey: shareAta }],
    });
    const plan = await buildKaminoWithdrawPlan(runtime, {
      owner,
      shares: "1",
      slot: 123n,
      vault: VAULT,
      rentRefundTo: LENDING_MARKET,
    });
    expect(plan.createsShareAccount).toBe(false);
    expect(
      plan.instructions.some((instruction) => isShareAtaCloseInstruction(instruction, shareAta))
    ).toBe(false);
  });

  it("keeps the state-only oracle fail-closed if an SDK path tries to price", async () => {
    await buildKaminoDepositPlan(runtime, { amount: "1", owner, vault: VAULT });

    let thrown: unknown;
    try {
      mocks.stateOnlyOracles[0]?.price;
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toMatchObject({
      code: "VAULT_UNREADABLE",
      cause: expect.stringMatching(/state-only reserve access attempted to price reserve/),
    });
  });
});

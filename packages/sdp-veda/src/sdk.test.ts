import {
  VEDA_ASSET_DATA_DISCRIMINATOR,
  VEDA_ASSET_DATA_LAYOUT,
} from "@sdp/earn/providers/veda/vault-state";
import { prepareRpcRead, withMinimumRpcSlot } from "@sdp/rpc/read-context";
import { VEDA_MAINNET_VAULTS, type VedaDeployment } from "@sdp/types/veda-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { type Address, address, getAddressEncoder, getBase64Decoder } from "@solana/kit";
import { findAssetDataPda } from "@vedatech/svm-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { accountExists } from "./accounts";
import {
  VEDA_DEPOSIT_ALLOWED_USER_ACCOUNT_INDEX,
  VEDA_DEPOSIT_DISCRIMINATOR,
} from "./allowed-user";
import { toClusterConfig, vedaShareAccountAddress } from "./programs";
import {
  VEDA_REQUEST_WITHDRAW_DISCRIMINATOR,
  VEDA_SETUP_USER_WITHDRAW_STATE_DISCRIMINATOR,
} from "./queue-rent";
import type { VedaRuntime } from "./types";

/**
 * Offline unit tests for the asset-resolution and error-mapping seams in
 * `sdk.ts`, with `@vedatech/svm-sdk` mocked at the module boundary.
 *
 * Mocking the SDK HERE does not breach the firewall: `sdk-construction.test.ts`
 * greps only non-test sources, and these tests exist precisely to pin behavior
 * the firewall makes hard to reach — above all the exit-safety rule that a
 * POSITION READ never consults a deposit gate. An earlier revision filtered on
 * `allowDeposits` for both money directions, which would have blanked holders'
 * portfolios whenever Veda paused deposits, so the rule gets its own suite.
 */

const mocks = vi.hoisted(() => ({
  vault: {
    validateCompatibility: vi.fn(),
    getState: vi.fn(),
    listAssets: vi.fn(),
    getUserPosition: vi.fn(),
    previewWithdraw: vi.fn(),
    previewDeposit: vi.fn(),
    previewRequestWithdrawal: vi.fn(),
    buildDeposit: vi.fn(),
    buildRequestWithdrawal: vi.fn(),
    buildCancelWithdrawal: vi.fn(),
    buildWithdraw: vi.fn(),
    getWithdrawalOptions: vi.fn(),
    getQueueWithdrawalAsset: vi.fn(),
    listOpenWithdrawalRequests: vi.fn(),
    getWithdrawalRequest: vi.fn(),
  },
  validateDeployment: vi.fn(),
  readMintDecimals: vi.fn(),
  accountExists: vi.fn(),
  minimumBalanceForRentExemption: vi.fn(),
  parseTransactionLifecycleEvents: vi.fn(),
  clientOptions: vi.fn(),
}));

// Partial: the client, the lifecycle parser and the error class are replaced;
// the PDA helpers stay the SDK's own.
vi.mock("@vedatech/svm-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@vedatech/svm-sdk")>()),
  createVedaClient: (options: unknown) => {
    mocks.clientOptions(options);
    return {
      validateDeployment: mocks.validateDeployment,
      vault: () => mocks.vault,
    };
  },
  parseTransactionLifecycleEvents: mocks.parseTransactionLifecycleEvents,
  VedaSdkError: class VedaSdkError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly context: Readonly<Record<string, unknown>> = {}
    ) {
      super(message);
    }
  },
}));
vi.mock("./mint", () => ({ readMintDecimals: mocks.readMintDecimals }));
// Partial: `initializedAccounts` stays real and reads through `fetch` below.
vi.mock("./accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accounts")>()),
  accountExists: mocks.accountExists,
  minimumBalanceForRentExemption: mocks.minimumBalanceForRentExemption,
}));
// Partial: a fresh client's RPC is only handed to the (mocked) SDK, so it stays
// inert. The shared clients read through the real transport, and `fetch`
// below answers the one batched read a queue operation sends.
vi.mock("./rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rpc")>()),
  createVedaRpc: vi.fn(() => ({})),
}));

import { createVedaRpc, withVedaOperationReads } from "./rpc";
import {
  buildVedaDepositPlan,
  buildVedaQueuedWithdrawalCancelPlan,
  buildVedaQueuedWithdrawalRequestPlan,
  buildVedaWithdrawPlan,
  parseVedaWithdrawalLifecycleEvents,
  previewVedaDeposit,
  previewVedaQueuedWithdrawal,
  previewVedaWithdraw,
  readVedaPosition,
  readVedaQueuedWithdrawalRequest,
  readVedaQueuedWithdrawalRequests,
  readVedaWithdrawalOptions,
  resetVedaCompatibilityCache,
  resetVedaReadCaches,
  VEDA_READ_CACHE_TTL_MS,
  vedaReadCacheSizes,
} from "./sdk";

const USDC_DEVNET = wellKnownMint("USDC", "devnet") as string;
const USDC_MAINNET = wellKnownMint("USDC", "mainnet-beta") as string;
const SHARE_MINT = "So11111111111111111111111111111111111111112";
const VAULT = address("7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx");
const OWNER = address("11111111111111111111111111111112");
const REQUEST = address("Vote111111111111111111111111111111111111111");
const QUEUE_STATE = address("SysvarRent111111111111111111111111111111111");
const SPONSOR = address("SysvarC1ock11111111111111111111111111111111");
const QUEUE_PROGRAM = address("Cchro8d7bN5Xfk77z9hJKxREJwSAjpz5K2seK4iNN396");

const DEPLOYMENT: VedaDeployment = {
  vaultProgramAddress: "5J76xGGXn5op9S48pMqWV6Ex48ZxsKsRs4bGeDzSHEVc",
  queueProgramAddress: QUEUE_PROGRAM,
  hookProgramAddress: "FSZPGBfPWb6fUQWSwiKv8de55NabpBWgPmB6RV7kDgv9",
  vaultStateAddresses: [String(VAULT)],
};
const config = toClusterConfig("devnet", DEPLOYMENT);
const runtime: VedaRuntime = { cluster: "devnet", rpcUrl: "https://rpc.test.invalid" };
const OTHER_SHARE_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

/** `getUserPosition` as the SDK answers it: the share account comes from the live share mint. */
function holding(shares: bigint, extra: { unlockTimestamp?: bigint } = {}, shareMint = SHARE_MINT) {
  return async (user: Address) => ({
    shareAccount: await vedaShareAccountAddress(user, address(shareMint)),
    shares,
    ...extra,
  });
}

/**
 * The vault as the mocked SDK reports it. The fronted asset's own account,
 * which the deposit gate reads live, carries the listing's `allowDeposits`
 * unless a test changes it.
 */
function primeVault(assets: { mint: string; allowDeposits: boolean }[]): void {
  const fronted = assets.find((asset) => asset.mint === USDC_DEVNET);
  assetData =
    fronted === undefined ? null : frontedAssetData({ allowDeposits: fronted.allowDeposits });
  mocks.validateDeployment.mockResolvedValue({});
  mocks.vault.validateCompatibility.mockResolvedValue({});
  mocks.vault.getState.mockResolvedValue({ shareMint: SHARE_MINT, shareDecimals: 6, vaultId: 7n });
  mocks.vault.listAssets.mockResolvedValue(
    assets.map((asset) => ({ mint: asset.mint, allowDeposits: asset.allowDeposits }))
  );
  mocks.vault.getUserPosition.mockImplementation(holding(2_500_000n));
  mocks.vault.previewWithdraw.mockResolvedValue({ assetsOut: 2_600_000n, assetDecimals: 6 });
  mocks.vault.getWithdrawalOptions.mockResolvedValue({
    instant: true,
    queued: true,
    withdrawAuthority: "11111111111111111111111111111111",
    queueState: "SysvarRent111111111111111111111111111111111",
  });
  mocks.vault.getQueueWithdrawalAsset.mockResolvedValue({
    asset: USDC_DEVNET,
    allowWithdrawals: true,
    secondsToMaturity: 60,
    minimumSecondsToDeadline: 120,
    maximumSecondsToDeadline: 7_776_000,
    minimumDiscountBps: 25,
    maximumDiscountBps: 500,
    minimumShares: 100_000n,
  });
  mocks.vault.previewRequestWithdrawal.mockResolvedValue({
    assetsOut: 2_487_500n,
    assetDecimals: 6,
    discountBps: 50,
    maturityTimestamp: 1_800_000_060n,
    deadlineTimestamp: 1_800_000_180n,
    issues: [],
  });
  mocks.vault.listOpenWithdrawalRequests.mockResolvedValue([]);
  mocks.vault.buildDeposit.mockResolvedValue({
    instructions: [
      {
        programAddress: config.vaultProgramAddress,
        accounts: [],
        data: new Uint8Array([1]),
      },
    ],
    requiredSignerAddresses: [OWNER],
    protectedInstructionGroups: [],
  });
  mocks.readMintDecimals.mockResolvedValue(6);
  mocks.accountExists.mockResolvedValue(true);
  mocks.minimumBalanceForRentExemption.mockResolvedValue(1_000n);
  mocks.parseTransactionLifecycleEvents.mockReturnValue([]);
}

/** A `getMultipleAccounts` the shared clients' transport sent. */
const sentAccountsSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.literal("getMultipleAccounts"),
  params: z.tuple([z.array(z.string()), z.record(z.string(), z.unknown())]),
});

/** Every batched account read the shared clients sent since the test began. */
let heldReads: { addresses: string[]; config: Record<string, unknown> }[] = [];

/** The fronted asset's `AssetData` account, as the fields `@sdp/earn` decodes. */
interface AssetDataFixture {
  assetMint: string;
  allowDeposits: boolean;
  vaultId: bigint;
  owner: string;
}

/** The fronted asset's own account, or null while the chain holds none. */
let assetData: AssetDataFixture | null = null;

/** Token accounts the chain already holds. */
let tokenAccounts: ReadonlySet<string> = new Set();

const RPC_TOKEN_ACCOUNT = {
  data: ["", "base64"],
  executable: false,
  lamports: 2_039_280,
  owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  space: 0,
};

function frontedAssetData(fields: Partial<AssetDataFixture>): AssetDataFixture {
  return {
    assetMint: USDC_DEVNET,
    allowDeposits: true,
    vaultId: 7n,
    owner: config.vaultProgramAddress,
    ...fields,
  };
}

/** That account as `getMultipleAccounts` answers it, at `@sdp/earn`'s IDL-pinned offsets. */
function rpcAssetData(fixture: AssetDataFixture) {
  const { offsets, size } = VEDA_ASSET_DATA_LAYOUT;
  const data = new Uint8Array(size);
  data.set(VEDA_ASSET_DATA_DISCRIMINATOR, offsets.discriminator);
  new DataView(data.buffer).setBigUint64(offsets.vaultId, fixture.vaultId, true);
  data.set(getAddressEncoder().encode(address(fixture.assetMint)), offsets.assetMint);
  data[offsets.allowDeposits] = fixture.allowDeposits ? 1 : 0;
  data[offsets.allowWithdrawals] = 1;
  return {
    data: [getBase64Decoder().decode(data), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: fixture.owner,
    space: size,
  };
}

/**
 * Answer each batched read at a slot past every scope's floor: every account
 * absent but the fronted asset's own, which is `assetData`, and `tokenAccounts`.
 */
function answerAccountReads() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const sent = sentAccountsSchema.parse(JSON.parse(String(init?.body)));
    heldReads.push({ addresses: sent.params[0], config: sent.params[1] });
    const [assetDataAddress] = await findAssetDataPda(
      config.vaultProgramAddress,
      VAULT,
      address(USDC_DEVNET)
    );
    const value = sent.params[0].map((key) => {
      if (tokenAccounts.has(key)) return RPC_TOKEN_ACCOUNT;
      return key === assetDataAddress && assetData !== null ? rpcAssetData(assetData) : null;
    });
    const result = { context: { slot: 150 }, value };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result }), {
      headers: { "content-type": "application/json" },
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetVedaCompatibilityCache();
  // Module-level caches outlive vi.clearAllMocks.
  resetVedaReadCaches();
  heldReads = [];
  assetData = null;
  tokenAccounts = new Set();
  answerAccountReads();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readVedaPosition never consults a deposit gate", () => {
  /**
   * THE EXIT-SAFETY REGRESSION TEST (ADR 0002). A routine Veda deposit pause
   * (`allow_deposits = false`) must leave holdings fully readable: the flag
   * gates money IN, and a read that consumed it would blank a customer's
   * portfolio at exactly the moment a pause makes them look.
   */
  it("returns shares and value while deposits are paused", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(position.shares).toBe("2.5");
    expect(position.withdrawableShares).toBe("2.5");
    expect(position.unlockTimestamp).toBeNull();
    expect(position.tokenValue).toBe("2.6");
    expect(String(position.tokenMint)).toBe(USDC_DEVNET);
    expect(String(position.shareMint)).toBe(SHARE_MINT);
  });

  /**
   * The Boring vault share lock covers the whole account until its unlock
   * instant, so redeemable-now is all-or-nothing: claiming locked shares
   * withdrawable would be a claim the chain state does not make.
   */
  it("reports locked shares as held but not withdrawable", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const unlockTimestamp = BigInt(Math.floor(Date.now() / 1000) + 3_600);
    mocks.vault.getUserPosition.mockImplementation(holding(2_500_000n, { unlockTimestamp }));

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(position.shares).toBe("2.5");
    expect(position.withdrawableShares).toBe("0");
    expect(position.unlockTimestamp).toBe(unlockTimestamp.toString());
  });

  it("still reads a zero balance without quoting a withdrawal", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);
    mocks.vault.getUserPosition.mockImplementation(holding(0n));

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(position.shares).toBe("0");
    expect(position.tokenValue).toBe("0");
    expect(mocks.vault.previewWithdraw).not.toHaveBeenCalled();
  });

  it("withholds only the valuation when the withdrawal quote fails", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);
    mocks.vault.previewWithdraw.mockRejectedValue(new Error("stale oracle"));

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(position.shares).toBe("2.5");
    expect(position.tokenValue).toBeUndefined();
  });
});

describe("position reads reuse the client and the vault's static facts", () => {
  const OTHER_OWNER = address("11111111111111111111111111111113");

  it("reads two holdings with one SDK client and one static-facts read", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    const [first, second] = await Promise.all([
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER }),
      readVedaPosition(runtime, config, { vault: VAULT, owner: OTHER_OWNER }),
    ]);
    const third = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(mocks.clientOptions).toHaveBeenCalledTimes(1);
    expect(mocks.clientOptions).toHaveBeenCalledWith(
      expect.objectContaining({ commitment: "confirmed" })
    );
    // The shared client reads through the de-duplicating transport, never a fresh client's.
    expect(createVedaRpc).not.toHaveBeenCalled();
    expect(mocks.vault.getState).toHaveBeenCalledTimes(1);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(1);
    expect(mocks.readMintDecimals).not.toHaveBeenCalled();
    // The holding and its value stay live on every read, each from one batched
    // read that names that holder's own records.
    expect(mocks.vault.getUserPosition).toHaveBeenCalledTimes(3);
    expect(mocks.vault.previewWithdraw).toHaveBeenCalledTimes(3);
    expect(heldReads).toHaveLength(3);
    for (const owner of [OWNER, OTHER_OWNER]) {
      const shareAccount = await vedaShareAccountAddress(owner, address(SHARE_MINT));
      expect(heldReads.some(({ addresses }) => addresses.includes(shareAccount))).toBe(true);
    }
    for (const position of [first, second, third]) {
      expect(position).toMatchObject({ shares: "2.5", tokenValue: "2.6" });
      expect(String(position.shareMint)).toBe(SHARE_MINT);
      expect(String(position.tokenMint)).toBe(USDC_DEVNET);
    }
  });

  it("re-reads everything once the cache window has passed", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });
      clock.mockReturnValue(now + VEDA_READ_CACHE_TTL_MS + 1);
      await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });
    } finally {
      clock.mockRestore();
    }

    expect(mocks.clientOptions).toHaveBeenCalledTimes(2);
    expect(mocks.vault.getState).toHaveBeenCalledTimes(2);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(2);
  });

  it("drops expired entries and caps the clients as new endpoints fill the caches", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const read = (rpcUrl: string) =>
      readVedaPosition({ ...runtime, rpcUrl }, config, { vault: VAULT, owner: OWNER });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await read("https://first.test.invalid");
      expect(vedaReadCacheSizes()).toEqual({
        clients: 1,
        shareFacts: 1,
        assetMints: 1,
        mintDecimals: 0,
      });
      clock.mockReturnValue(now + VEDA_READ_CACHE_TTL_MS + 1);
      await read("https://second.test.invalid");
      expect(vedaReadCacheSizes()).toEqual({
        clients: 1,
        shareFacts: 1,
        assetMints: 1,
        mintDecimals: 0,
      });
      for (let index = 0; index < 40; index += 1) {
        await read(`https://rpc-${index}.test.invalid`);
      }
    } finally {
      clock.mockRestore();
    }
    expect(vedaReadCacheSizes()).toEqual({
      clients: 32,
      shareFacts: 41,
      assetMints: 41,
      mintDecimals: 0,
    });
  });

  it("never reuses a client whose program validation rejected", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.validateDeployment.mockRejectedValueOnce(new Error("validation unavailable"));

    await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });
    await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(mocks.clientOptions).toHaveBeenCalledTimes(2);
  });

  it("never remembers a failed asset resolution", async () => {
    primeVault([{ mint: USDC_MAINNET, allowDeposits: true }]);
    await expect(
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    ).rejects.toMatchObject({ code: "UNSUPPORTED_VAULT" });

    mocks.vault.listAssets.mockResolvedValue([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(String(position.tokenMint)).toBe(USDC_DEVNET);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(2);
  });

  it("re-reads the vault state when the live share account belongs to another mint", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });
    mocks.vault.getState.mockResolvedValue({
      shareMint: OTHER_SHARE_MINT,
      shareDecimals: 6,
      vaultId: 7n,
    });
    mocks.vault.getUserPosition.mockImplementation(holding(2_500_000n, {}, OTHER_SHARE_MINT));

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(String(position.shareMint)).toBe(OTHER_SHARE_MINT);
    expect(mocks.vault.getState).toHaveBeenCalledTimes(2);
  });

  it("refuses a share account that belongs to neither the cached nor the live mint", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getUserPosition.mockImplementation(holding(2_500_000n, {}, OTHER_SHARE_MINT));

    await expect(
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
    expect(mocks.vault.getState).toHaveBeenCalledTimes(2);
  });

  it("reports the vault-state failure first, as the sequential read did", async () => {
    primeVault([{ mint: USDC_MAINNET, allowDeposits: true }]);
    const stateFailure = new Error("vault state unavailable");
    mocks.vault.getState.mockRejectedValue(stateFailure);
    mocks.vault.getUserPosition.mockRejectedValue(new Error("share account unavailable"));

    await expect(
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE", cause: stateFailure });
  });

  it("fills the shared facts outside a caller's minimum-slot scope", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    // The minContextSlot the confirmation-context middleware would add to an
    // account read issued at this point: present only inside a scoped read.
    const scopedSlot = () =>
      (
        prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] }) as {
          params: [unknown, { minContextSlot?: number }];
        }
      ).params[1].minContextSlot;
    const seen: Record<string, number | undefined> = {};
    mocks.clientOptions.mockImplementation(() => {
      seen.construction = scopedSlot();
    });
    mocks.vault.getState.mockImplementation(async () => {
      seen.getState = scopedSlot();
      return { shareMint: SHARE_MINT, shareDecimals: 6, vaultId: 7n };
    });
    mocks.vault.listAssets.mockImplementation(async () => {
      seen.listAssets = scopedSlot();
      return [{ mint: USDC_DEVNET, allowDeposits: true }];
    });
    const held = holding(2_500_000n);
    mocks.vault.getUserPosition.mockImplementation(async (user: Address) => {
      seen.getUserPosition = scopedSlot();
      return held(user);
    });

    // The batched read is the scope's one observation: answered at slot 150,
    // it establishes the minimum slot 100 the scope asks for.
    await expect(
      withMinimumRpcSlot(100, () =>
        readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
      )
    ).resolves.toMatchObject({ shares: "2.5" });

    expect(heldReads.map(({ config: options }) => options)).toEqual([
      { commitment: "confirmed", encoding: "base64", minContextSlot: 100 },
    ]);
    expect(seen).toEqual({
      construction: undefined,
      getState: undefined,
      listAssets: undefined,
      getUserPosition: 100,
    });
  });

  it("shares the client and the static facts with deposits and exits", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.previewDeposit.mockResolvedValue({
      sharesOut: 999_990n,
      shareDecimals: 6,
      issues: [],
    });
    mocks.vault.previewWithdraw.mockResolvedValue({
      assetsOut: 2_600_000n,
      assetDecimals: 6,
      issues: [],
    });
    mocks.vault.buildWithdraw.mockResolvedValue({ instructions: [] });

    // Each in its own operation scope, as `VedaVaultDirectClient` runs it.
    await withVedaOperationReads(() =>
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    );
    await withVedaOperationReads(() =>
      previewVedaDeposit(runtime, config, { vault: VAULT, amount: "1" })
    );
    await withVedaOperationReads(() =>
      buildVedaDepositPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        amount: "1.5",
        minSharesOut: "1.4",
      })
    );
    await withVedaOperationReads(() =>
      previewVedaWithdraw(runtime, config, { vault: VAULT, shares: "2.5" })
    );
    await withVedaOperationReads(() =>
      buildVedaWithdrawPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        shares: "2.5",
        minAmountOut: "2.49",
      })
    );

    // One shared client; only the deposit's compatibility check builds a
    // client of its own, over a fresh RPC.
    expect(mocks.clientOptions).toHaveBeenCalledTimes(2);
    expect(createVedaRpc).toHaveBeenCalledTimes(1);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(1);
    expect(mocks.readMintDecimals).toHaveBeenCalledTimes(1);
    // One batched read per operation, at the client's commitment: the quote
    // context, the holder's records for a position or a build, the queue state
    // for an exit build. The deposit's live asset check is answered from its batch.
    expect(heldReads.map(({ addresses }) => addresses.length)).toEqual([6, 4, 6, 4, 7]);
    for (const { addresses, config: options } of heldReads) {
      expect(addresses).toContain(VAULT);
      expect(options).toEqual({ commitment: "confirmed", encoding: "base64" });
    }
  });

  it("maps a failed batched read like the SDK read it replaces", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const failure = new Error("connection reset");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
    const unreadable = { code: "VAULT_UNREADABLE", cause: failure };

    await expect(
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    ).rejects.toMatchObject(unreadable);
    await expect(
      previewVedaDeposit(runtime, config, { vault: VAULT, amount: "1" })
    ).rejects.toMatchObject(unreadable);
    await expect(
      buildVedaDepositPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        amount: "1.5",
        minSharesOut: "1.4",
      })
    ).rejects.toMatchObject(unreadable);
    await expect(
      previewVedaWithdraw(runtime, config, { vault: VAULT, shares: "2.5" })
    ).rejects.toMatchObject(unreadable);
    await expect(
      buildVedaWithdrawPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        shares: "2.5",
        minAmountOut: "2.49",
      })
    ).rejects.toMatchObject(unreadable);
    expect(mocks.vault.getUserPosition).not.toHaveBeenCalled();
    expect(mocks.vault.previewDeposit).not.toHaveBeenCalled();
    expect(mocks.vault.buildDeposit).not.toHaveBeenCalled();
    expect(mocks.vault.previewWithdraw).not.toHaveBeenCalled();
    expect(mocks.vault.buildWithdraw).not.toHaveBeenCalled();
  });
});

describe("asset resolution is cluster-exact", () => {
  it.each(VEDA_MAINNET_VAULTS)(
    "reads $name using its pinned asset even when both assets exist and deposits are paused",
    async (vault) => {
      primeVault(
        VEDA_MAINNET_VAULTS.map((entry) => ({ mint: entry.assetMint, allowDeposits: false }))
      );
      const position = await readVedaPosition(
        { ...runtime, cluster: "mainnet-beta" },
        toClusterConfig("mainnet-beta", DEPLOYMENT),
        { vault: address(vault.vaultStateAddress), owner: OWNER }
      );
      expect(position.tokenMint).toBe(vault.assetMint);
      expect(position.shares).toBe("2.5");
    }
  );

  it.each(VEDA_MAINNET_VAULTS)(
    "refuses $name when only the other PRIME asset is configured",
    async (vault) => {
      primeVault(
        VEDA_MAINNET_VAULTS.filter((entry) => entry.assetMint !== vault.assetMint).map((entry) => ({
          mint: entry.assetMint,
          allowDeposits: true,
        }))
      );
      await expect(
        readVedaPosition(
          { ...runtime, cluster: "mainnet-beta" },
          toClusterConfig("mainnet-beta", DEPLOYMENT),
          { vault: address(vault.vaultStateAddress), owner: OWNER }
        )
      ).rejects.toMatchObject({ code: "UNSUPPORTED_VAULT" });
    }
  );

  /**
   * Mainnet USDC and devnet USDC share a symbol but are different mints. A
   * devnet vault whose asset config names the mainnet mint must be refused as
   * unsupported — spending or valuing against it would target an account that
   * does not exist on the chain in play.
   */
  it("does not treat the other cluster's mint of a declared symbol as SDP's asset", async () => {
    primeVault([{ mint: USDC_MAINNET, allowDeposits: true }]);

    await expect(
      readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER })
    ).rejects.toMatchObject({ code: "UNSUPPORTED_VAULT" });
  });

  it("collapses the cross-cluster pair to this cluster's own mint", async () => {
    primeVault([
      { mint: USDC_MAINNET, allowDeposits: true },
      { mint: USDC_DEVNET, allowDeposits: true },
    ]);

    const position = await readVedaPosition(runtime, config, { vault: VAULT, owner: OWNER });

    expect(String(position.tokenMint)).toBe(USDC_DEVNET);
  });
});

describe("buildVedaDepositPlan owns the deposit gate", () => {
  const input = { vault: VAULT, owner: OWNER, amount: "1.5", minSharesOut: "1.4" };

  it("refuses a paused asset with the caller-visible DEPOSIT_REFUSED", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);

    await expect(buildVedaDepositPlan(runtime, config, input)).rejects.toMatchObject({
      code: "DEPOSIT_REFUSED",
      message: expect.stringContaining("deposits disabled"),
    });
    expect(mocks.vault.buildDeposit).not.toHaveBeenCalled();
  });

  it("builds when the asset takes deposits", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    const plan = await buildVedaDepositPlan(runtime, config, input);

    expect(String(plan.assetIdentity.depositTokenMint)).toBe(USDC_DEVNET);
    expect(plan.accepted).toEqual({ amount: "1.5", minSharesOut: "1.4" });
    expect(mocks.vault.buildDeposit).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 1_500_000n,
        protection: { minAmountOut: 1_400_000n },
      })
    );
  });

  it("maps an unusable share-decimal count into the package taxonomy", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getState.mockResolvedValue({
      shareMint: SHARE_MINT,
      shareDecimals: 200,
      vaultId: 7n,
    });

    await expect(buildVedaDepositPlan(runtime, config, input)).rejects.toMatchObject({
      code: "VAULT_UNREADABLE",
      message: expect.stringContaining("share-mint decimal count"),
    });
  });

  /**
   * The cached asset mint records WHICH asset SDP fronts, not whether the vault
   * takes it: a pause that lands inside the cache window must refuse the very
   * next deposit.
   */
  it("re-reads allowDeposits live on every build, never from the cached asset", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    await buildVedaDepositPlan(runtime, config, input);

    assetData = frontedAssetData({ allowDeposits: false });
    await expect(buildVedaDepositPlan(runtime, config, input)).rejects.toMatchObject({
      code: "DEPOSIT_REFUSED",
    });

    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(1);
    expect(mocks.vault.buildDeposit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is gone", null],
    ["belongs to another vault", frontedAssetData({ vaultId: 8n })],
    ["names another mint", frontedAssetData({ assetMint: USDC_MAINNET })],
    ["is owned by another program", frontedAssetData({ owner: DEPLOYMENT.hookProgramAddress })],
  ])("refuses as the live listing would when the asset's account %s", async (_case, account) => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    assetData = account;

    await expect(buildVedaDepositPlan(runtime, config, input)).rejects.toMatchObject({
      code: "UNSUPPORTED_VAULT",
      message: expect.stringContaining("configures no asset SDP fronts"),
    });
    expect(mocks.vault.buildDeposit).not.toHaveBeenCalled();

    // The cached mint is dropped with it, so the next deposit resolves afresh.
    assetData = frontedAssetData({});
    await buildVedaDepositPlan(runtime, config, input);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(2);
  });
});

describe("rent attribution and share-account truth", () => {
  const input = { vault: VAULT, owner: OWNER, amount: "1.5", minSharesOut: "1.4" };
  const SPONSOR = address("SysvarRecentB1ockHashes11111111111111111111");
  const SHARE_ATA = address("SysvarRent111111111111111111111111111111111");
  const VAULT_ATA = address("SysvarC1ock11111111111111111111111111111111");
  const VAULT_HOLDER = address("Stake11111111111111111111111111111111111111");
  const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const SYSTEM = address("11111111111111111111111111111111");
  const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

  /** The SDK's own ATA-create shape: funding payer at account index 0. */
  const ataCreate = (payer: unknown, ata: unknown, wallet: unknown, mint: string) => ({
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: payer, role: 3 },
      { address: ata, role: 1 },
      { address: wallet, role: 0 },
      { address: address(mint), role: 0 },
      { address: SYSTEM, role: 0 },
      { address: TOKEN_2022, role: 0 },
    ],
    data: new Uint8Array([1]),
  });
  const depositInstruction = {
    programAddress: config.vaultProgramAddress,
    accounts: [],
    data: new Uint8Array([7]),
  };

  function primeDepositWithCreates(): void {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.buildDeposit.mockResolvedValue({
      instructions: [
        ataCreate(OWNER, SHARE_ATA, OWNER, SHARE_MINT),
        ataCreate(OWNER, VAULT_ATA, VAULT_HOLDER, USDC_DEVNET),
        depositInstruction,
      ],
      requiredSignerAddresses: [OWNER],
      protectedInstructionGroups: [],
    });
  }

  /**
   * THE SPONSORSHIP CONTRACT (PRO-1736). The SDK hardcodes the owner as every
   * ATA create's funding payer; honoring `rentPayer` means those creates are
   * re-funded, or a zero-SOL custody wallet fails its first deposit with the
   * fee sponsored and the rent not — the smoky failure of 2026-09-02.
   */
  it("charges the sponsor for every missing ATA, preserving order", async () => {
    primeDepositWithCreates();
    mocks.accountExists.mockResolvedValue(false);

    const plan = await buildVedaDepositPlan(runtime, config, { ...input, rentPayer: SPONSOR });

    expect(plan.instructions).toHaveLength(3);
    expect(plan.instructions[0]?.accounts?.[0]).toEqual({ address: SPONSOR, role: 3 });
    expect(plan.instructions[1]?.accounts?.[0]).toEqual({ address: SPONSOR, role: 3 });
    // Everything that is not the funding payer survives verbatim.
    expect(plan.instructions[0]?.accounts?.[1]).toEqual({ address: SHARE_ATA, role: 1 });
    expect(plan.instructions[2]).toEqual(depositInstruction);
    // A missing share account means THIS deposit pays its rent.
    expect(plan.createsShareAccount).toBe(true);
    // Asked through the operation's client, which its batched read answers.
    expect(mocks.accountExists).toHaveBeenCalledWith(expect.anything(), "confirmed", SHARE_ATA);
  });

  // Kora charges the sponsor full rent for each create it funds, even a no-op,
  // which put every sponsored deposit over mainnet's per-transaction cap.
  it("creates only the missing accounts when a sponsor pays, and still reports the share account", async () => {
    primeDepositWithCreates();
    mocks.accountExists.mockResolvedValue(true);
    tokenAccounts = new Set([SHARE_ATA, VAULT_ATA]);

    const repeat = await buildVedaDepositPlan(runtime, config, { ...input, rentPayer: SPONSOR });

    expect(repeat.instructions).toEqual([depositInstruction]);
    expect(repeat.createsShareAccount).toBe(false);

    mocks.accountExists.mockResolvedValue(false);
    tokenAccounts = new Set([VAULT_ATA]);

    const first = await buildVedaDepositPlan(runtime, config, { ...input, rentPayer: SPONSOR });

    expect(first.instructions).toHaveLength(2);
    expect(first.instructions[0]?.accounts?.[1]).toEqual({ address: SHARE_ATA, role: 1 });
    expect(first.createsShareAccount).toBe(true);
  });

  it("leaves the owner as the funding payer when no rentPayer is supplied", async () => {
    primeDepositWithCreates();
    mocks.accountExists.mockResolvedValue(false);

    const plan = await buildVedaDepositPlan(runtime, config, input);

    expect(plan.instructions[0]?.accounts?.[0]).toEqual({ address: OWNER, role: 3 });
    expect(plan.instructions[1]?.accounts?.[0]).toEqual({ address: OWNER, role: 3 });
    // Truth about rent is reported either way — the funder differs, not the fact.
    expect(plan.createsShareAccount).toBe(true);
    // A wallet-paid create of an existing account is free, so nobody asks.
    expect(heldReads.flatMap((read) => read.addresses)).not.toContain(VAULT_ATA);
  });

  it("omits createsShareAccount when the plan creates no share account", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    const plan = await buildVedaDepositPlan(runtime, config, input);

    expect("createsShareAccount" in plan).toBe(false);
    expect(mocks.accountExists).not.toHaveBeenCalled();
  });

  it("charges the sponsor for the exit's asset-account create too", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.buildWithdraw.mockResolvedValue({
      instructions: [ataCreate(OWNER, VAULT_ATA, OWNER, USDC_DEVNET), depositInstruction],
    });

    const plan = await buildVedaWithdrawPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      shares: "2.5",
      minAmountOut: "2.49",
      rentPayer: SPONSOR,
    });

    expect(plan.instructions[0]?.accounts?.[0]).toEqual({ address: SPONSOR, role: 3 });
    // No share account is ever created on the way out, so nothing is claimed.
    expect("createsShareAccount" in plan).toBe(false);
    expect(mocks.accountExists).not.toHaveBeenCalled();
  });
});

describe("a sponsored first deposit pre-funds the allowed-user rent", () => {
  const input = { vault: VAULT, owner: OWNER, amount: "1.5", minSharesOut: "1.4" };
  const SPONSOR = address("SysvarRecentB1ockHashes11111111111111111111");
  const ALLOWED_USER = address("SysvarEpochSchedu1e111111111111111111111111");
  const SYSTEM = "11111111111111111111111111111111";

  /**
   * A deposit instruction as the SDK actually emits it: the vault program,
   * the real Anchor discriminator, allowed_user at its IDL-pinned index.
   */
  function vedaDeposit() {
    const accounts = Array.from({ length: 20 }, (_, index) => ({
      address: index === VEDA_DEPOSIT_ALLOWED_USER_ACCOUNT_INDEX ? ALLOWED_USER : OWNER,
      role: index === 0 ? 3 : 1,
    }));
    return {
      programAddress: config.vaultProgramAddress,
      accounts,
      data: new Uint8Array([...VEDA_DEPOSIT_DISCRIMINATOR, 1, 2, 3]),
    };
  }

  function primeFirstDeposit(allowedUserExists: boolean): void {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.buildDeposit.mockResolvedValue({
      instructions: [vedaDeposit()],
      requiredSignerAddresses: [OWNER],
      protectedInstructionGroups: [],
    });
    mocks.accountExists.mockImplementation(
      async (...[, , account]: Parameters<typeof accountExists>) =>
        account !== ALLOWED_USER || allowedUserExists
    );
    mocks.minimumBalanceForRentExemption.mockResolvedValue(1_171_605n);
  }

  /**
   * THE PROGRAM-RENT GAP (smoky 2026-09-02, second layer). The vault program
   * creates the depositor's AllowedUser record inside the deposit instruction
   * and charges the SIGNER — a payer the ATA swap cannot reach — so a
   * sponsored plan must hand the owner exactly that rent first, or a zero-SOL
   * custody wallet fails its first deposit with everything else sponsored.
   */
  it("prepends one System transfer of the account's live rent", async () => {
    primeFirstDeposit(false);

    const plan = await buildVedaDepositPlan(runtime, config, { ...input, rentPayer: SPONSOR });

    expect(plan.instructions).toHaveLength(2);
    const [prefund, deposit] = plan.instructions;
    expect(String(prefund?.programAddress)).toBe(SYSTEM);
    expect(prefund?.accounts?.[0]).toMatchObject({ address: SPONSOR, role: 3 });
    expect(prefund?.accounts?.[1]).toMatchObject({ address: OWNER, role: 1 });
    const data = prefund?.data as Uint8Array;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    expect(view.getUint32(0, true)).toBe(2);
    expect(view.getBigUint64(4, true)).toBe(1_171_605n);
    // The deposit instruction itself survives verbatim, still after the prefund.
    expect(deposit).toEqual(vedaDeposit());
    // Sized from the chain the plan targets, never a hardcoded lamport figure.
    expect(mocks.minimumBalanceForRentExemption).toHaveBeenCalledWith(runtime.rpcUrl, 57);
  });

  it("adds nothing when the allowed-user record already exists", async () => {
    primeFirstDeposit(true);

    const plan = await buildVedaDepositPlan(runtime, config, { ...input, rentPayer: SPONSOR });

    expect(plan.instructions).toHaveLength(1);
    expect(mocks.minimumBalanceForRentExemption).not.toHaveBeenCalled();
  });

  it("adds nothing without a sponsor: the owner funds its own record", async () => {
    primeFirstDeposit(false);

    const plan = await buildVedaDepositPlan(runtime, config, input);

    expect(plan.instructions).toHaveLength(1);
    // Unsponsored builds never even ask: the answer could not change the plan.
    expect(mocks.accountExists).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      ALLOWED_USER
    );
    expect(mocks.minimumBalanceForRentExemption).not.toHaveBeenCalled();
  });
});

describe("previewVedaDeposit is an ungated read", () => {
  it("keeps a deposit cap reached between the quote and build distinct from a pause", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const { VedaSdkError } = await import("@vedatech/svm-sdk");
    for (const [issue, code] of [
      ["DEPOSIT_CAP_EXCEEDED", "DEPOSIT_LIMIT_EXCEEDED"],
      ["TELLER_PAUSED", "DEPOSIT_REFUSED"],
    ] as const) {
      mocks.vault.buildDeposit.mockRejectedValueOnce(
        new VedaSdkError("INVALID_AMOUNT", "Deposit refused", { issue })
      );
      await expect(
        buildVedaDepositPlan(runtime, config, {
          vault: VAULT,
          owner: OWNER,
          amount: "1",
          minSharesOut: "0.9",
        })
      ).rejects.toMatchObject({ code });
    }
  });

  it("explains a deposit that rounds to zero shares at quote and build time", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const { VedaSdkError } = await import("@vedatech/svm-sdk");
    const error = new VedaSdkError("ZERO_SHARES", "Too small to mint one atomic share");
    mocks.vault.previewDeposit.mockResolvedValue({
      sharesOut: 0n,
      shareDecimals: 6,
      issues: [error],
    });
    mocks.vault.buildDeposit.mockRejectedValueOnce(error);
    const input = { vault: VAULT, amount: "0.000001" };
    const message = "Deposit more to receive shares.";

    await expect(previewVedaDeposit(runtime, config, input)).resolves.toMatchObject({
      sharesOut: "0",
      issues: [{ code: "ZERO_SHARES", message }],
    });
    await expect(
      buildVedaDepositPlan(runtime, config, { ...input, owner: OWNER, minSharesOut: "0.000001" })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT", message });
  });

  it("returns the vault's own numbers and reports issues instead of throwing", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.previewDeposit.mockResolvedValue({
      sharesOut: 999_990n,
      shareDecimals: 6,
      issues: [{ code: "DEPOSIT_CAP_EXCEEDED", message: "The vault deposit cap is exceeded" }],
    });

    const quote = await previewVedaDeposit(runtime, config, { vault: VAULT, amount: "1" });

    expect(quote.sharesOut).toBe("0.99999");
    expect(quote.shareDecimals).toBe(6);
    expect(quote.issues).toEqual([
      { code: "DEPOSIT_CAP_EXCEEDED", message: "The vault deposit cap is exceeded" },
    ]);
    expect(mocks.vault.previewDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1_000_000n })
    );
    // A quote is a READ: no compatibility gate, no queue demand — gating it
    // would be a read consuming a money-in gate (ADR 0002). The gate's own
    // client is never even built.
    expect(mocks.vault.validateCompatibility).not.toHaveBeenCalled();
    expect(createVedaRpc).not.toHaveBeenCalled();
  });

  it("refuses an over-precise amount as the caller's INVALID_AMOUNT", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    await expect(
      previewVedaDeposit(runtime, config, { vault: VAULT, amount: "1.0000001" })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    expect(mocks.vault.previewDeposit).not.toHaveBeenCalled();
  });
});

describe("buildVedaWithdrawPlan is the ungated instant exit", () => {
  const input = { vault: VAULT, owner: OWNER, shares: "2.5", minAmountOut: "2.49" };

  it("builds without any deployment or queue gate — exits never inherit money-in checks", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);
    mocks.vault.buildWithdraw.mockResolvedValue({
      instructions: [
        { programAddress: config.vaultProgramAddress, accounts: [], data: new Uint8Array([2]) },
      ],
    });

    const plan = await buildVedaWithdrawPlan(runtime, config, input);

    expect(plan.accepted).toEqual({ shares: "2.5", minAmountOut: "2.49" });
    expect(String(plan.assetIdentity.depositTokenMint)).toBe(USDC_DEVNET);
    expect(mocks.vault.buildWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({
        shares: 2_500_000n,
        protection: { minAmountOut: 2_490_000n },
      })
    );
    // No money-in gate on the way out: deposits are DISABLED above and the
    // exit still built, and the compatibility gate was never consulted.
    expect(mocks.vault.validateCompatibility).not.toHaveBeenCalled();
    expect(createVedaRpc).not.toHaveBeenCalled();
  });

  it("encodes an explicit zero floor and accepts none when the caller names no minimum", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.buildWithdraw.mockResolvedValue({
      instructions: [
        { programAddress: config.vaultProgramAddress, accounts: [], data: new Uint8Array([2]) },
      ],
    });

    const plan = await buildVedaWithdrawPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      shares: "2.5",
    });

    expect(plan.accepted).toEqual({ shares: "2.5" });
    expect(mocks.vault.buildWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ shares: 2_500_000n, protection: { minAmountOut: 0n } })
    );
  });

  it("maps a vault exit refusal to WITHDRAW_REFUSED with the SDK's own sentence", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const { VedaSdkError } = await import("@vedatech/svm-sdk");
    mocks.vault.buildWithdraw.mockRejectedValue(
      new VedaSdkError("SHARE_LOCKED", "Shares are locked until the unlock timestamp")
    );

    await expect(buildVedaWithdrawPlan(runtime, config, input)).rejects.toMatchObject({
      code: "WITHDRAW_REFUSED",
      message: expect.stringContaining("Shares are locked"),
    });
  });

  it("refuses over-precise shares as the caller's INVALID_AMOUNT", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    await expect(
      buildVedaWithdrawPlan(runtime, config, { ...input, shares: "2.5000001" })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    expect(mocks.vault.buildWithdraw).not.toHaveBeenCalled();
  });
});

describe("previewVedaWithdraw is an ungated read", () => {
  it("blocks an instant withdrawal that rounds down to zero", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.previewWithdraw.mockResolvedValue({ assetsOut: 0n, assetDecimals: 6, issues: [] });

    await expect(
      previewVedaWithdraw(runtime, config, { vault: VAULT, shares: "0.000001" })
    ).resolves.toMatchObject({
      assetsOut: "0",
      issues: [
        { code: "ZERO_ASSETS_OUT", message: "You'd receive nothing. Try withdrawing more shares." },
      ],
    });
  });

  it("returns the vault's own numbers and reports issues instead of throwing", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);
    mocks.vault.previewWithdraw.mockResolvedValue({
      assetsOut: 2_497_000n,
      assetDecimals: 6,
      issues: [{ code: "SHARE_LOCKED", message: "Shares are locked" }],
    });

    const quote = await previewVedaWithdraw(runtime, config, { vault: VAULT, shares: "2.5" });

    expect(quote.assetsOut).toBe("2.497");
    expect(quote.assetDecimals).toBe(6);
    expect(quote.issues).toEqual([{ code: "SHARE_LOCKED", message: "Shares are locked" }]);
    expect(mocks.vault.previewWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ shares: 2_500_000n })
    );
    expect(mocks.vault.validateCompatibility).not.toHaveBeenCalled();
    expect(createVedaRpc).not.toHaveBeenCalled();
  });
});

function queuedRequestView(overrides: Record<string, unknown> = {}) {
  return {
    address: REQUEST,
    user: OWNER,
    vaultId: 7n,
    nonce: 3n,
    asset: USDC_DEVNET,
    shares: 2_500_000n,
    assets: 2_487_500n,
    creationTimestamp: 1_800_000_000n,
    maturityTimestamp: 1_800_000_060n,
    deadlineTimestamp: 1_800_000_180n,
    status: "pending" as const,
    ...overrides,
  };
}

function queueInstruction(
  discriminator: readonly number[],
  accounts: readonly { address: string; role: number }[]
) {
  return {
    programAddress: QUEUE_PROGRAM,
    accounts: accounts.map((account) => ({
      address: address(account.address),
      role: account.role,
    })),
    data: new Uint8Array([...discriminator, 0]),
  };
}

describe("readVedaWithdrawalOptions", () => {
  it("reports instant and queued routes independently with decimal queue limits", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: false }]);

    const options = await readVedaWithdrawalOptions(runtime, config, { vault: VAULT });

    expect(options).toEqual({
      instant: true,
      queued: true,
      withdrawAuthority: address("11111111111111111111111111111111"),
      queueState: QUEUE_STATE,
      queueAsset: {
        assetMint: address(USDC_DEVNET),
        allowWithdrawals: true,
        secondsToMaturity: 60,
        minimumSecondsToDeadline: 120,
        maximumSecondsToDeadline: 7_776_000,
        minimumDiscountBps: 25,
        maximumDiscountBps: 500,
        minimumShares: "0.1",
        shareDecimals: 6,
      },
    });
  });

  it("preserves a missing asset-specific queue configuration as null", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getQueueWithdrawalAsset.mockResolvedValue(null);

    await expect(
      readVedaWithdrawalOptions(runtime, config, { vault: VAULT })
    ).resolves.toMatchObject({ queued: false, queueAsset: null });
  });

  it("does not advertise a queued route when the configured asset is paused", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getQueueWithdrawalAsset.mockResolvedValue({
      asset: USDC_DEVNET,
      allowWithdrawals: false,
      secondsToMaturity: 60,
      minimumSecondsToDeadline: 120,
      maximumSecondsToDeadline: 7_776_000,
      minimumDiscountBps: 25,
      maximumDiscountBps: 500,
      minimumShares: 100_000n,
    });

    await expect(
      readVedaWithdrawalOptions(runtime, config, { vault: VAULT })
    ).resolves.toMatchObject({
      queued: false,
      queueAsset: { allowWithdrawals: false },
    });
  });
});

describe("queue operations reuse the shared client and the vault's static facts", () => {
  const TERMS = { shares: "2.5", discountBps: 50, deadlineSeconds: 120 };

  function primeCancel(): void {
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "expiredCancelable",
      request: queuedRequestView({ status: "expiredCancelable" }),
    });
    mocks.vault.buildCancelWithdrawal.mockResolvedValue({ instructions: [] });
  }

  it("reads options, quotes and builds with one client, one facts read and one mint read", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    primeCancel();
    mocks.vault.buildRequestWithdrawal.mockResolvedValue({
      instructions: [
        queueInstruction(VEDA_REQUEST_WITHDRAW_DISCRIMINATOR, [
          { address: OWNER, role: 3 },
          ...Array.from({ length: 4 }, () => ({ address: OWNER, role: 0 })),
          { address: REQUEST, role: 1 },
        ]),
      ],
    });

    await readVedaWithdrawalOptions(runtime, config, { vault: VAULT });
    await previewVedaQueuedWithdrawal(runtime, config, { vault: VAULT, ...TERMS });
    await buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      ...TERMS,
    });
    await buildVedaQueuedWithdrawalCancelPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      request: REQUEST,
    });

    expect(mocks.clientOptions).toHaveBeenCalledTimes(1);
    expect(mocks.clientOptions).toHaveBeenCalledWith(
      expect.objectContaining({ commitment: "confirmed" })
    );
    // The shared client reads through the de-duplicating transport, never a fresh client's.
    expect(createVedaRpc).not.toHaveBeenCalled();
    expect(mocks.vault.getState).toHaveBeenCalledTimes(1);
    expect(mocks.vault.listAssets).toHaveBeenCalledTimes(1);
    expect(mocks.readMintDecimals).toHaveBeenCalledTimes(1);
    // One batched read per operation, at the client's commitment: options read
    // the vault and its queue, a quote adds the asset data and both mints, a
    // build adds the escrow, the hook and the holder, a cancel the request.
    expect(heldReads.map(({ addresses }) => addresses.length)).toEqual([3, 6, 14, 8]);
    for (const { addresses, config: options } of heldReads) {
      expect(addresses).toContain(VAULT);
      expect(options).toEqual({ commitment: "confirmed", encoding: "base64" });
    }
    // The build's quote is part of the build: the SDK is asked for each once.
    expect(mocks.vault.previewRequestWithdrawal).toHaveBeenCalledTimes(2);
    expect(mocks.vault.buildRequestWithdrawal).toHaveBeenCalledTimes(1);
  });

  it("never remembers a failed facts read", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const failure = new Error("vault state unavailable");
    mocks.vault.getState.mockRejectedValueOnce(failure);

    await expect(
      readVedaWithdrawalOptions(runtime, config, { vault: VAULT })
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE", cause: failure });
    await expect(
      readVedaWithdrawalOptions(runtime, config, { vault: VAULT })
    ).resolves.toMatchObject({ queued: true });
    expect(mocks.vault.getState).toHaveBeenCalledTimes(2);
  });

  it("maps a failed batched read like the SDK read it replaces", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    primeCancel();
    const failure = new Error("connection reset");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);

    await expect(
      readVedaWithdrawalOptions(runtime, config, { vault: VAULT })
    ).rejects.toMatchObject({
      code: "VAULT_UNREADABLE",
      message: expect.stringContaining("could not read withdrawal options"),
      cause: failure,
    });
    await expect(
      previewVedaQueuedWithdrawal(runtime, config, { vault: VAULT, ...TERMS })
    ).rejects.toMatchObject({ code: "VAULT_UNREADABLE", cause: failure });
    await expect(
      buildVedaQueuedWithdrawalCancelPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        request: REQUEST,
      })
    ).rejects.toMatchObject({
      code: "VAULT_UNREADABLE",
      message: expect.stringContaining(`could not read withdrawal request ${REQUEST}`),
      cause: failure,
    });
    expect(mocks.vault.getWithdrawalOptions).not.toHaveBeenCalled();
    expect(mocks.vault.previewRequestWithdrawal).not.toHaveBeenCalled();
    expect(mocks.vault.getWithdrawalRequest).not.toHaveBeenCalled();
  });

  it("issues the batched read in the caller's minimum-slot scope and the fills outside it", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    const scopedSlot = () =>
      (
        prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] }) as {
          params: [unknown, { minContextSlot?: number }];
        }
      ).params[1].minContextSlot;
    const seen: Record<string, number | undefined> = {};
    mocks.vault.getState.mockImplementation(async () => {
      seen.getState = scopedSlot();
      return { shareMint: SHARE_MINT, shareDecimals: 6, vaultId: 7n };
    });
    mocks.vault.getWithdrawalOptions.mockImplementation(async () => {
      seen.getWithdrawalOptions = scopedSlot();
      return {
        instant: true,
        queued: true,
        withdrawAuthority: "11111111111111111111111111111111",
        queueState: QUEUE_STATE,
      };
    });

    // The batched read is the scope's one observation: answered at slot 150,
    // it establishes the minimum slot 100 the scope asks for.
    await expect(
      withMinimumRpcSlot(100, () => readVedaWithdrawalOptions(runtime, config, { vault: VAULT }))
    ).resolves.toMatchObject({ queued: true });

    expect(heldReads.map(({ config: options }) => options)).toEqual([
      { commitment: "confirmed", encoding: "base64", minContextSlot: 100 },
    ]);
    expect(seen).toEqual({ getState: undefined, getWithdrawalOptions: 100 });
  });
});

describe("previewVedaQueuedWithdrawal", () => {
  it("passes exact atomics to the SDK and returns JSON-safe decimal and timestamp fields", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    const quote = await previewVedaQueuedWithdrawal(runtime, config, {
      vault: VAULT,
      shares: "2.5",
      discountBps: 50,
      deadlineSeconds: 120,
    });

    expect(mocks.vault.previewRequestWithdrawal).toHaveBeenCalledWith({
      asset: address(USDC_DEVNET),
      shares: 2_500_000n,
      discountBps: 50,
      deadlineSeconds: 120,
    });
    expect(quote).toEqual({
      assetMint: address(USDC_DEVNET),
      shares: "2.5",
      shareDecimals: 6,
      assets: "2.4875",
      assetDecimals: 6,
      discountBps: 50,
      maturityTimestamp: "1800000060",
      deadlineTimestamp: "1800000180",
      issues: [],
    });
  });

  it.each([
    ["fractional discount", { discountBps: 1.5 }],
    ["negative deadline", { deadlineSeconds: -1 }],
    ["oversized discount", { discountBps: 65_536 }],
  ])("rejects %s before asking the SDK", async (_label, override) => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);

    await expect(
      previewVedaQueuedWithdrawal(runtime, config, {
        vault: VAULT,
        shares: "2.5",
        discountBps: 50,
        deadlineSeconds: 120,
        ...override,
      })
    ).rejects.toMatchObject({ code: "INVALID_QUEUE_PARAMETERS" });
    expect(mocks.vault.previewRequestWithdrawal).not.toHaveBeenCalled();
  });
});

describe("buildVedaQueuedWithdrawalRequestPlan", () => {
  it("keeps a queue pause ahead of a zero payout at build time", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.previewRequestWithdrawal.mockResolvedValue({
      assetsOut: 0n,
      discountBps: 100,
      maturityTimestamp: 1_800_000_060n,
      deadlineTimestamp: 1_800_000_180n,
      issues: [{ code: "QUEUE_PAUSED", message: "Withdrawal queue is paused" }],
    });
    await expect(
      buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        shares: "0.000001",
        discountBps: 100,
        deadlineSeconds: 120,
      })
    ).rejects.toMatchObject({ code: "WITHDRAW_REFUSED", message: "Withdrawal queue is paused" });
    expect(mocks.vault.buildRequestWithdrawal).not.toHaveBeenCalled();
  });

  function primeRequestPlan(includeUserState: boolean): void {
    const setup = queueInstruction(VEDA_SETUP_USER_WITHDRAW_STATE_DISCRIMINATOR, [
      { address: OWNER, role: 3 },
      { address: QUEUE_STATE, role: 1 },
      { address: "11111111111111111111111111111111", role: 0 },
    ]);
    const requestAccounts: { address: string; role: number }[] = Array.from({ length: 17 }, () => ({
      address: OWNER,
      role: 0,
    }));
    requestAccounts[0] = { address: OWNER, role: 3 };
    requestAccounts[5] = { address: REQUEST, role: 1 };
    const request = queueInstruction(VEDA_REQUEST_WITHDRAW_DISCRIMINATOR, requestAccounts);
    mocks.vault.buildRequestWithdrawal.mockResolvedValue({
      instructions: [...(includeUserState ? [setup] : []), request],
    });
  }

  it("exposes the request PDA and labels preview metadata as expected state", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    primeRequestPlan(false);

    const plan = await buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      shares: "2.5",
      discountBps: 50,
      deadlineSeconds: 120,
    });

    expect(plan.requestAddress).toBe(REQUEST);
    expect(plan.accepted).toEqual({ shares: "2.5" });
    expect(plan.expectedRequest).toEqual({
      assetMint: address(USDC_DEVNET),
      shares: "2.5",
      assets: "2.4875",
      discountBps: 50,
      maturityTimestamp: "1800000060",
      deadlineTimestamp: "1800000180",
    });
  });

  it("pre-funds the owner for both queue accounts when a sponsor pays first-request rent", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    primeRequestPlan(true);
    mocks.minimumBalanceForRentExemption.mockImplementation(async (_rpc, bytes: number) =>
      bytes === 16 ? 160n : 1_200n
    );

    const plan = await buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      rentPayer: SPONSOR,
      shares: "2.5",
      discountBps: 50,
      deadlineSeconds: 120,
    });

    expect(mocks.minimumBalanceForRentExemption.mock.calls.map((call) => call[1])).toEqual([
      16, 120,
    ]);
    const [prefund] = plan.instructions;
    expect(String(prefund?.programAddress)).toBe("11111111111111111111111111111111");
    expect(prefund?.accounts?.[0]).toMatchObject({ address: SPONSOR, role: 3 });
    expect(prefund?.accounts?.[1]).toMatchObject({ address: OWNER, role: 1 });
    const data = prefund?.data as Uint8Array;
    expect(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(4, true)).toBe(
      1_360n
    );
  });

  it("refuses a plan whose queue instruction does not expose this owner's request PDA", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.buildRequestWithdrawal.mockResolvedValue({
      instructions: [
        queueInstruction(VEDA_REQUEST_WITHDRAW_DISCRIMINATOR, [
          { address: SPONSOR, role: 3 },
          { address: OWNER, role: 0 },
          { address: OWNER, role: 0 },
          { address: OWNER, role: 0 },
          { address: OWNER, role: 0 },
          { address: REQUEST, role: 1 },
        ]),
      ],
    });

    await expect(
      buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        shares: "2.5",
        discountBps: 50,
        deadlineSeconds: 120,
      })
    ).rejects.toMatchObject({ code: "INCOMPATIBLE_DEPLOYMENT" });
  });
});

describe("queued withdrawal lifecycle reads", () => {
  it("reads durable queue state at finality while keeping previews at confirmed", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "pending",
      request: queuedRequestView(),
    });
    // Each read starts from empty caches, so it constructs the client it reads through.
    const commitmentOf = async (read: () => Promise<unknown>) => {
      resetVedaReadCaches();
      mocks.clientOptions.mockClear();
      await read();
      return mocks.clientOptions.mock.calls.map(
        ([options]) => (options as { commitment: string }).commitment
      );
    };

    await expect(
      commitmentOf(() =>
        readVedaQueuedWithdrawalRequest(runtime, config, { vault: VAULT, request: REQUEST })
      )
    ).resolves.toEqual(["finalized"]);
    await expect(
      commitmentOf(() =>
        readVedaQueuedWithdrawalRequests(runtime, config, { vault: VAULT, owner: OWNER })
      )
    ).resolves.toEqual(["finalized"]);
    await expect(
      commitmentOf(() =>
        previewVedaQueuedWithdrawal(runtime, config, {
          vault: VAULT,
          shares: "2.5",
          discountBps: 50,
          deadlineSeconds: 120,
        })
      )
    ).resolves.toEqual(["confirmed"]);
  });

  it("lists only the SDP-facing asset and converts every atomic/timestamp field", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.listOpenWithdrawalRequests.mockResolvedValue([
      queuedRequestView(),
      queuedRequestView({ address: QUEUE_STATE, asset: USDC_MAINNET }),
    ]);

    await expect(
      readVedaQueuedWithdrawalRequests(runtime, config, { vault: VAULT, owner: OWNER })
    ).resolves.toEqual([
      {
        requestAddress: REQUEST,
        vault: VAULT,
        owner: OWNER,
        nonce: "3",
        assetMint: address(USDC_DEVNET),
        shares: "2.5",
        assets: "2.4875",
        creationTimestamp: "1800000000",
        maturityTimestamp: "1800000060",
        deadlineTimestamp: "1800000180",
        status: "pending",
      },
    ]);
  });

  it("preserves the SDK's closed-or-unknown terminal answer", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "closedOrUnknown",
      request: null,
    });

    await expect(
      readVedaQueuedWithdrawalRequest(runtime, config, { vault: VAULT, request: REQUEST })
    ).resolves.toEqual({
      requestAddress: REQUEST,
      status: "closedOrUnknown",
      request: null,
    });
    expect(mocks.vault.listAssets).not.toHaveBeenCalled();
  });

  it("reads an open request and rejects an asset outside SDP's vault surface", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "fulfillable",
      request: queuedRequestView({ status: "fulfillable" }),
    });

    await expect(
      readVedaQueuedWithdrawalRequest(runtime, config, { vault: VAULT, request: REQUEST })
    ).resolves.toMatchObject({ status: "fulfillable", request: { assets: "2.4875" } });

    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "pending",
      request: queuedRequestView({ asset: USDC_MAINNET }),
    });
    await expect(
      readVedaQueuedWithdrawalRequest(runtime, config, { vault: VAULT, request: REQUEST })
    ).rejects.toMatchObject({ code: "UNSUPPORTED_VAULT" });
  });
});

describe("buildVedaQueuedWithdrawalCancelPlan", () => {
  it("builds the post-deadline return and carries the shares being recovered", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "expiredCancelable",
      request: queuedRequestView({ status: "expiredCancelable" }),
    });
    mocks.vault.buildCancelWithdrawal.mockResolvedValue({
      instructions: [
        queueInstruction(
          [112, 53, 226, 58, 158, 30, 37, 168],
          [
            { address: OWNER, role: 3 },
            { address: SHARE_MINT, role: 0 },
            { address: REQUEST, role: 1 },
          ]
        ),
      ],
    });

    const plan = await buildVedaQueuedWithdrawalCancelPlan(runtime, config, {
      vault: VAULT,
      owner: OWNER,
      request: REQUEST,
    });

    expect(mocks.vault.buildCancelWithdrawal).toHaveBeenCalledWith({
      owner: OWNER,
      request: REQUEST,
    });
    expect(plan.accepted).toEqual({ shares: "2.5" });
    // The live request comes back with it, so a caller that checks it reads nothing again.
    expect(mocks.vault.getWithdrawalRequest).toHaveBeenCalledTimes(1);
    expect(plan.request).toEqual({
      requestAddress: REQUEST,
      vault: VAULT,
      owner: OWNER,
      nonce: "3",
      assetMint: address(USDC_DEVNET),
      shares: "2.5",
      assets: "2.4875",
      creationTimestamp: "1800000000",
      maturityTimestamp: "1800000060",
      deadlineTimestamp: "1800000180",
      status: "expiredCancelable",
    });
  });

  it("refuses a closed request without constructing a cancellation", async () => {
    primeVault([{ mint: USDC_DEVNET, allowDeposits: true }]);
    mocks.vault.getWithdrawalRequest.mockResolvedValue({
      address: REQUEST,
      status: "closedOrUnknown",
      request: null,
    });

    await expect(
      buildVedaQueuedWithdrawalCancelPlan(runtime, config, {
        vault: VAULT,
        owner: OWNER,
        request: REQUEST,
      })
    ).rejects.toMatchObject({ code: "WITHDRAWAL_REQUEST_NOT_FOUND" });
    expect(mocks.vault.buildCancelWithdrawal).not.toHaveBeenCalled();
  });
});

describe("parseVedaWithdrawalLifecycleEvents", () => {
  it("keeps only queue lifecycle events and decimalizes their atomic fields", () => {
    mocks.parseTransactionLifecycleEvents.mockReturnValue([
      { kind: "deposit", assetsIn: 1n },
      {
        kind: "withdrawalRequested",
        queueState: QUEUE_STATE,
        request: REQUEST,
        vaultId: 7n,
        user: OWNER,
        assetMint: USDC_DEVNET,
        nonce: 3n,
        shares: 2_500_000n,
        assets: 2_487_500n,
        creationTime: 1_800_000_000n,
        maturityTime: 1_800_000_060n,
        deadline: 1_800_000_180n,
      },
      {
        kind: "withdrawalCancelled",
        queueState: QUEUE_STATE,
        request: REQUEST,
        vaultId: 7n,
        user: OWNER,
        assetMint: USDC_DEVNET,
        nonce: 3n,
        sharesReturned: 2_500_000n,
        cancelledAt: 1_800_000_181n,
      },
      {
        kind: "withdrawalFulfilled",
        queueState: QUEUE_STATE,
        request: REQUEST,
        vaultId: 7n,
        user: OWNER,
        assetMint: USDC_DEVNET,
        nonce: 3n,
        sharesBurned: 2_500_000n,
        assetsPaid: 2_487_500n,
        vaultAssetsOut: 2_490_000n,
        excessReturned: 2_500n,
        fulfilledAt: 1_800_000_100n,
      },
    ]);

    const receipt = {
      transaction: { message: { accountKeys: [QUEUE_PROGRAM] } },
      meta: { err: null, logMessages: [] },
    };
    const events = parseVedaWithdrawalLifecycleEvents(receipt, {
      queueProgramAddress: QUEUE_PROGRAM,
      shareDecimals: 6,
      assetDecimals: 6,
    });

    expect(mocks.parseTransactionLifecycleEvents).toHaveBeenCalledWith(receipt, [QUEUE_PROGRAM]);

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      kind: "withdrawalRequested",
      requestAddress: REQUEST,
      shares: "2.5",
      assets: "2.4875",
      maturityTimestamp: "1800000060",
    });
    expect(events[1]).toMatchObject({ kind: "withdrawalCancelled", sharesReturned: "2.5" });
    expect(events[2]).toMatchObject({
      kind: "withdrawalFulfilled",
      sharesBurned: "2.5",
      assetsPaid: "2.4875",
      excessReturned: "0.0025",
    });
  });
});

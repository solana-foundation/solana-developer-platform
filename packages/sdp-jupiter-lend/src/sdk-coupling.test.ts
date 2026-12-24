import {
  getDepositContext,
  getLendingProgram,
  getLendingTokenDetails,
  getLiquidityProgramId,
  getOrCreateATAInstruction,
  getWithdrawContext,
} from "@jup-ag/lend/earn";
import { assertFireblocksProposal } from "@sdp/custody/testing/fireblocks-proposal";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_MARKETS,
  JUPITER_LEND_USDC,
  JUPITER_LEND_USDT,
} from "@sdp/types/jupiter-lend-programs";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import {
  type AccountInfo,
  Connection,
  PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JupiterLendVaultDirectClient } from "./client";
import { jupiterLendConnection } from "./rpc";

/**
 * Pins what the client assumes about the REAL `@jup-ag/lend` SDK, against an
 * in-process chain: the lending lookup the PDA shim answers, the mint fields
 * the SDK reads, the share ATA it derives, and the instructions it builds.
 * Lookup, deposit quotes and sponsored builds cover every admitted market.
 * The remaining tests use USDT.
 */

const RPC = "https://rpc.coupling.invalid";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const LENDING_PROGRAM = new PublicKey(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]);
const LIQUIDITY_PROGRAM = getLiquidityProgramId("main");
const REWARDS_PROGRAM = new PublicKey("jup7TthsMgcR9Y3L277b8Eo9uboVSmu1utkuXHNUKar");
const LENDING_DISCRIMINATOR = "PiDuNSLmEPr";
const FIXED_MS = Date.UTC(2026, 9, 2, 12, 0, 0);
const NOW_S = Math.floor(FIXED_MS / 1000);
const holder = new PublicKey("11111111111111111111111111111112");
const newcomer = new PublicKey("11111111111111111111111111111113");
const others = [
  new PublicKey("11111111111111111111111111111114"),
  new PublicKey("11111111111111111111111111111115"),
];
const runtime = { environment: "production" as const, env: {} };

const pda = (seeds: Buffer[], program: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];
const ata = (owner: PublicKey, mint: PublicKey) =>
  pda([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM);
const lendingAccount = (asset: PublicKey, share: PublicKey) =>
  pda([Buffer.from("lending"), asset.toBuffer(), share.toBuffer()], LENDING_PROGRAM);

const plain = new Connection(RPC, {
  commitment: "confirmed",
  fetch: (input, init) => fetch(input, init),
});
const chain = new Map<string, { owner: PublicKey; data: Buffer }>();
let requests: Array<{ method: string; params: unknown[] }> = [];
let catalogueRequests = 0;
/** Replaces the chain's answer to one JSON-RPC request. */
let inject: ((method: string, params: unknown[]) => Response | undefined) | undefined;

function mint(supply: bigint): Buffer {
  const data = Buffer.alloc(82);
  data.writeBigUInt64LE(supply, 36);
  data.writeUInt8(6, 44);
  data.writeUInt8(1, 45);
  return data;
}

function tokenAccount(mintKey: PublicKey, owner: PublicKey, amount: bigint): Buffer {
  const data = Buffer.alloc(165);
  mintKey.toBuffer().copy(data, 0);
  owner.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  data.writeUInt8(1, 108);
  return data;
}

function memcmpBytes(bytes: string): Buffer {
  return bytes === LENDING_DISCRIMINATOR
    ? Buffer.from([135, 199, 82, 16, 249, 131, 182, 241])
    : new PublicKey(bytes).toBuffer();
}

function accountJson(account: { owner: PublicKey; data: Buffer }) {
  return {
    data: [account.data.toString("base64"), "base64"],
    executable: false,
    lamports: 2_039_280,
    owner: account.owner.toBase58(),
    rentEpoch: 0,
    space: account.data.length,
  };
}

function rpcResult(method: string, params: unknown[]): unknown {
  const context = { slot: 370_000_000 };
  const address = String(params[0]);
  if (method === "getAccountInfo") {
    const account = chain.get(address);
    return { context, value: account ? accountJson(account) : null };
  }
  if (method === "getMultipleAccounts") {
    return {
      context,
      // SAFETY: this answers the web3.js transport, whose getMultipleAccounts
      // request always params `[addresses: string[], config]`, so params[0]
      // is the array of base58 address strings.
      value: (params[0] as string[]).map((address) => {
        const account = chain.get(address);
        return account ? accountJson(account) : null;
      }),
    };
  }
  if (method === "getTokenSupply") {
    const account = chain.get(address);
    const amount = account?.data.readBigUInt64LE(36) ?? 0n;
    return {
      context,
      value: { amount: amount.toString(), decimals: 6, uiAmount: 0, uiAmountString: "0" },
    };
  }
  if (method === "getProgramAccounts") {
    const filters = (params[1] as { filters: Array<{ memcmp: { offset: number; bytes: string } }> })
      .filters;
    return [...chain.entries()]
      .filter(
        ([, account]) =>
          account.owner.toBase58() === address &&
          filters.every(({ memcmp }) => {
            const bytes = memcmpBytes(memcmp.bytes);
            return account.data.subarray(memcmp.offset, memcmp.offset + bytes.length).equals(bytes);
          })
      )
      .map(([pubkey, account]) => ({ pubkey, account: accountJson(account) }));
  }
  throw new Error(`coupling chain: ${method} is not modelled`);
}

beforeAll(async () => {
  for (const admitted of JUPITER_LEND_MARKETS) {
    const ASSET = new PublicKey(admitted.assetMint);
    const SHARE = new PublicKey(admitted.shareMint);
    const LENDING = lendingAccount(ASSET, SHARE);
    const RESERVE = pda([Buffer.from("reserve"), ASSET.toBuffer()], LIQUIDITY_PROGRAM);
    const SUPPLY = pda(
      [Buffer.from("user_supply_position"), ASSET.toBuffer(), LENDING.toBuffer()],
      LIQUIDITY_PROGRAM
    );
    const REWARDS = pda(
      [Buffer.from("lending_rewards_rate_model"), ASSET.toBuffer()],
      REWARDS_PROGRAM
    );
    const coder = getLendingProgram({ connection: plain, market: "main" }).coder.accounts;
    chain.set(ASSET.toBase58(), { owner: TOKEN_PROGRAM, data: mint(2_000_000_000_000_000n) });
    chain.set(SHARE.toBase58(), { owner: TOKEN_PROGRAM, data: mint(48_123_456_789_012n) });
    chain.set(LENDING.toBase58(), {
      owner: LENDING_PROGRAM,
      data: await coder.encode("lending", {
        mint: ASSET,
        fTokenMint: SHARE,
        lendingId: 4,
        decimals: 6,
        rewardsRateModel: REWARDS,
        liquidityExchangePrice: new BN("1200000000000"),
        tokenExchangePrice: new BN("1051854000000"),
        lastUpdateTimestamp: new BN(NOW_S - 3600),
        tokenReservesLiquidity: RESERVE,
        supplyPositionOnLiquidity: SUPPLY,
        bump: 254,
      }),
    });
    chain.set(SUPPLY.toBase58(), {
      owner: LIQUIDITY_PROGRAM,
      data: await coder.encode("userSupplyPosition", {
        protocol: LENDING,
        mint: ASSET,
        withInterest: 1,
        amount: new BN("14000000000000"),
        withdrawalLimit: new BN(0),
        decayAmount: new BN(0),
        lastUpdate: new BN(NOW_S - 60),
        expandPct: 0,
        expandDuration: 0,
        decayDuration: 0,
        baseWithdrawalLimit: new BN(0),
        status: 0,
      }),
    });
    chain.set(RESERVE.toBase58(), {
      owner: LIQUIDITY_PROGRAM,
      data: await coder.encode("tokenReserve", {
        mint: ASSET,
        vault: RESERVE,
        borrowRate: 612,
        feeOnInterest: 1000,
        lastUtilization: 8123,
        lastUpdateTimestamp: new BN(NOW_S - 60),
        supplyExchangePrice: new BN("1200000412345"),
        borrowExchangePrice: new BN("1300000987654"),
        maxUtilization: 9500,
        totalSupplyWithInterest: new BN("14000000000000"),
        totalSupplyInterestFree: new BN(0),
        totalBorrowWithInterest: new BN("11000000000000"),
        totalBorrowInterestFree: new BN(0),
        totalClaimAmount: new BN(0),
        interactingProtocol: PublicKey.default,
        interactingTimestamp: new BN(0),
        interactingBalance: new BN(0),
      }),
    });
    chain.set(REWARDS.toBase58(), {
      owner: REWARDS_PROGRAM,
      data: await coder.encode("lendingRewardsRateModel", {
        mint: ASSET,
        startTvl: new BN(1_000_000),
        duration: new BN(365 * 86_400),
        startTime: new BN(NOW_S - 30 * 86_400),
        yearlyReward: new BN("50000000000"),
        nextDuration: new BN(0),
        nextRewardAmount: new BN(0),
        bump: 253,
      }),
    });
    chain.set(ata(holder, SHARE).toBase58(), {
      owner: TOKEN_PROGRAM,
      data: tokenAccount(SHARE, holder, 1_234_567_890n),
    });
    chain.set(ata(holder, ASSET).toBase58(), {
      owner: TOKEN_PROGRAM,
      data: tokenAccount(ASSET, holder, 10_000_000n),
    });
    for (const [index, owner] of others.entries()) {
      chain.set(ata(owner, SHARE).toBase58(), {
        owner: TOKEN_PROGRAM,
        data: tokenAccount(SHARE, owner, BigInt(index + 1) * 1_000_000n),
      });
    }
  }
});

beforeEach(() => {
  requests = [];
  catalogueRequests = 0;
  inject = undefined;
  vi.spyOn(Date, "now").mockReturnValue(FIXED_MS);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      // Every answer lands on a later macrotask, so requests issued together
      // are in flight together, as they are on a real network.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (String(input).startsWith("https://lite-api.jup.ag/")) {
        catalogueRequests += 1;
        return Response.json(
          JUPITER_LEND_MARKETS.map((admitted) => ({
            address: admitted.shareMint,
            assetAddress: admitted.assetMint,
            decimals: admitted.decimals,
            liquiditySupplyData: {
              withdrawable: admitted.symbol === "USDC" ? "1000000" : "4100000000000",
            },
          }))
        );
      }
      const { method, params } = JSON.parse(String(init?.body)) as {
        method: string;
        params: unknown[];
      };
      requests.push({ method, params });
      return (
        inject?.(method, params) ??
        Response.json({ jsonrpc: "2.0", id: "1", result: rpcResult(method, params) })
      );
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** RPC requests per method, plus the withdrawal-liquidity catalogue reads. */
function requestCounts() {
  const counts: Record<string, number> = { catalogue: catalogueRequests };
  for (const { method } of requests) counts[method] = (counts[method] ?? 0) + 1;
  return counts;
}

/** HTTP 500 for the one account read of `address`. */
const failAccountRead = (address: PublicKey) => (method: string, params: unknown[]) =>
  method === "getAccountInfo" && params[0] === address.toBase58()
    ? new Response("upstream unavailable", { status: 500 })
    : undefined;

const client = () =>
  new JupiterLendVaultDirectClient(
    async () => RPC,
    async (_label, operation) => operation(() => undefined)
  );

const details = (value: Awaited<ReturnType<typeof getLendingTokenDetails>>) =>
  Object.fromEntries(Object.entries(value).map(([field, item]) => [field, String(item)]));

function earnInstruction(instruction: TransactionInstruction) {
  return {
    programAddress: instruction.programId.toBase58(),
    accounts: instruction.keys.map((key) => ({
      address: key.pubkey.toBase58(),
      role: (key.isSigner ? 2 : 0) + (key.isWritable ? 1 : 0),
    })),
    data: instruction.data.toString("base64"),
  };
}

// Shared inputs for the USDT-only cases.
const market = JUPITER_LEND_USDT;
const ASSET = new PublicKey(market.assetMint);
const SHARE = new PublicKey(market.shareMint);

const deposit = (owner: PublicKey) =>
  client().buildVaultDeposit(runtime, {
    providerReference: market.assetMint,
    owner: owner.toBase58(),
    amount: "25.5",
    minSharesOut: "24",
  });

const withdrawal = (owner: PublicKey) =>
  client().buildVaultWithdrawal(runtime, {
    providerReference: market.assetMint,
    owner: owner.toBase58(),
    shares: "10",
    minAmountOut: "10.4",
  });

/** The SDK-only plan for `deposit(owner)`, read through `plain`. */
async function sdkDeposit(owner: PublicKey) {
  const context = await getDepositContext({
    asset: ASSET,
    signer: owner,
    connection: plain,
    market: "main",
  });
  const ataIxs = await getOrCreateATAInstruction(owner, context.fTokenMint, plain);
  const depositIx = await getLendingProgram({ connection: plain, market: "main", signer: owner })
    .methods.depositWithMinAmountOut(new BN(25_500_000), new BN(24_000_000))
    .accounts(context)
    .instruction();
  return { ataIxs, instructions: [...ataIxs, depositIx].map(earnInstruction) };
}

/** The SDK-only plan for `withdrawal(owner)`, read through `plain`. */
async function sdkWithdrawal(owner: PublicKey) {
  const context = await getWithdrawContext({
    asset: ASSET,
    signer: owner,
    connection: plain,
    market: "main",
  });
  const ataIxs = await getOrCreateATAInstruction(owner, ASSET, plain);
  const redeemIx = await getLendingProgram({ connection: plain, market: "main", signer: owner })
    .methods.redeemWithMinAmountOut(new BN(10_000_000), new BN(10_400_000))
    .accounts(context)
    .instruction();
  return { ataIxs, instructions: [...ataIxs, redeemIx].map(earnInstruction) };
}

/** A connection whose mint answers record every field the SDK reads from them. */
function recordingMints(fields: Set<string>) {
  return new Proxy(plain, {
    get(target, property, receiver) {
      if (property !== "getAccountInfo") return Reflect.get(target, property, receiver);
      return async (address: PublicKey, config?: Parameters<Connection["getAccountInfo"]>[1]) => {
        if (!address.equals(ASSET) && !address.equals(SHARE))
          return target.getAccountInfo(address, config);
        const info = await target.getAccountInfo(address, config);
        return new Proxy(info ?? {}, {
          get(account, field) {
            if (field !== "then") fields.add(String(field));
            return Reflect.get(account, field);
          },
        }) as AccountInfo<Buffer>;
      };
    },
  });
}

it("declares the SDK's Liquidity program for mainnet sponsorship only", () => {
  expect(client().sponsoredPrograms("mainnet-beta")).toEqual([
    ATA_PROGRAM.toBase58(),
    LENDING_PROGRAM.toBase58(),
    LIQUIDITY_PROGRAM.toBase58(),
  ]);
  expect(client().sponsoredPrograms("devnet")).toEqual([ATA_PROGRAM.toBase58()]);
});

describe.each(JUPITER_LEND_MARKETS)("$symbol lending", (admitted) => {
  const ASSET = new PublicKey(admitted.assetMint);
  const SHARE = new PublicKey(admitted.shareMint);
  const LENDING = lendingAccount(ASSET, SHARE);

  it.each([
    { destination: "missing", owner: newcomer, createsAta: true },
    { destination: "existing", owner: holder, createsAta: false },
  ])(
    "limits the sponsor to ATA rent when the ATA is $destination",
    async ({ owner, createsAta }) => {
      const rentPayer = "11111111111111111111111111111116";
      const input = { providerReference: admitted.assetMint, owner: owner.toBase58(), rentPayer };
      const deposit = await client().buildVaultDeposit(runtime, {
        ...input,
        amount: "1",
        minSharesOut: "0.8",
      });
      const withdrawal = await client().buildVaultWithdrawal(runtime, {
        ...input,
        shares: "1",
        minAmountOut: "1",
      });
      expect(requests.map((request) => request.params[0])).toEqual([
        ata(owner, SHARE).toBase58(),
        ata(owner, ASSET).toBase58(),
      ]);
      for (const [plan, mint] of [
        [deposit, SHARE],
        [withdrawal, ASSET],
      ] as const) {
        const { instructions } = plan;
        expect(instructions).toHaveLength(createsAta ? 2 : 1);
        if (createsAta) {
          expect(instructions[0]?.programAddress).toBe(ATA_PROGRAM.toBase58());
          expect(instructions[0]?.accounts.slice(0, 4)).toEqual([
            { address: rentPayer, role: 3 },
            { address: ata(owner, mint).toBase58(), role: 1 },
            { address: input.owner, role: 0 },
            { address: mint.toBase58(), role: 0 },
          ]);
        }
        const earn = instructions.at(-1);
        expect(earn?.programAddress).toBe(LENDING_PROGRAM.toBase58());
        expect(earn?.accounts).toContainEqual({ address: LIQUIDITY_PROGRAM.toBase58(), role: 0 });
        expect(earn?.accounts.filter(({ role }) => role >= 2)).toEqual([
          { address: input.owner, role: 3 },
        ]);
        expect(earn?.accounts.map(({ address }) => address)).not.toContain(rentPayer);
      }
    }
  );

  it("binds missing deposit account errors to the owner's asset ATA in the SDK plan", async () => {
    const vault = client();
    expect(vault.depositSource("devnet")).toBeUndefined();
    const source = vault.depositSource(admitted.cluster);
    if (!source) throw new Error("Missing Jupiter Lend deposit source");
    expect(source.name).toBe("depositor_token_account");
    const plan = await vault.buildVaultDeposit(runtime, {
      providerReference: admitted.assetMint,
      owner: newcomer.toBase58(),
      amount: "1",
      minSharesOut: "0.8",
    });
    const instruction = plan.instructions.at(-1);
    expect(instruction?.programAddress).toBe(source.programAddress);
    expect(instruction?.accounts[source.slot]).toEqual({
      address: ata(newcomer, ASSET).toBase58(),
      role: 1,
    });
    expect(requests.map((request) => request.params[0])).toEqual([ata(newcomer, SHARE).toBase58()]);
  });

  it("quotes the registered deposit after both liquidity floors", async () => {
    // At 1.200000412345 the program credits 8 raw units for 10 atoms, then
    // 9 asset atoms, which mint 8 shares. Converting 10 directly predicts 9.
    await expect(
      client().quoteVaultDeposit(runtime, {
        providerReference: admitted.assetMint,
        amount: "0.00001",
      })
    ).resolves.toEqual({
      sharesOut: "0.000008",
      shareDecimals: 6,
      providerFee: "0",
      blockingIssues: [],
    });
  });

  it("quotes no provider fee on a direct redemption", async () => {
    await expect(
      client().quoteVaultWithdrawal(runtime, {
        providerReference: admitted.assetMint,
        shares: "0.5",
      })
    ).resolves.toMatchObject({ providerFee: "0", blockingIssues: [] });
  });

  it("looks the lending account up with exactly the query the PDA shim answers", async () => {
    const scan = vi.spyOn(Connection.prototype, "getProgramAccounts");
    await getLendingTokenDetails({ lendingToken: SHARE, connection: plain, market: "main" });
    expect(scan).toHaveBeenCalledTimes(1);
    const [programId, config] = scan.mock.calls[0] ?? [];
    expect(programId?.equals(LENDING_PROGRAM)).toBe(true);
    expect(config).toEqual({
      commitment: "confirmed",
      filters: [
        { memcmp: { offset: 0, bytes: LENDING_DISCRIMINATOR } },
        { memcmp: { bytes: admitted.shareMint, offset: 40 } },
      ],
    });
  });

  it("returns the same lending details through the PDA shim as through the scan", async () => {
    const scanned = await getLendingTokenDetails({
      lendingToken: SHARE,
      connection: plain,
      market: "main",
    });
    requests = [];
    const shimmed = await getLendingTokenDetails({
      lendingToken: SHARE,
      connection: jupiterLendConnection(RPC),
      market: "main",
    });
    expect(details(shimmed)).toEqual(details(scanned));
    expect(requests.map((request) => request.method)).not.toContain("getProgramAccounts");
    expect(requests).toContainEqual({
      method: "getAccountInfo",
      params: [LENDING.toBase58(), { encoding: "base64", commitment: "confirmed" }],
    });
  });
});

describe("USDT SDK coupling", () => {
  it("reads nothing but the owner of the pinned mints for contexts and ATA creates", async () => {
    const fields = new Set<string>();
    const connection = recordingMints(fields);
    await getDepositContext({ asset: ASSET, signer: holder, connection, market: "main" });
    await getWithdrawContext({ asset: ASSET, signer: holder, connection, market: "main" });
    await getOrCreateATAInstruction(newcomer, SHARE, connection);
    await getOrCreateATAInstruction(newcomer, ASSET, connection);
    expect([...fields]).toEqual(["owner"]);
  });

  it("derives the share and asset accounts the client reads", async () => {
    const withdraw = await getWithdrawContext({
      asset: ASSET,
      signer: holder,
      connection: plain,
      market: "main",
    });
    const deposit = await getDepositContext({
      asset: ASSET,
      signer: holder,
      connection: plain,
      market: "main",
    });
    expect(withdraw.fTokenMint.equals(SHARE)).toBe(true);

    requests = [];
    await client().readVaultPositions(runtime, {
      owner: holder.toBase58(),
      providerReferences: [market.assetMint],
    });
    expect(requests[0]?.params[0]).toBe(withdraw.ownerTokenAccount.toBase58());

    requests = [];
    await client().buildVaultDeposit(runtime, {
      providerReference: market.assetMint,
      owner: holder.toBase58(),
      amount: "1",
      minSharesOut: "0.9",
    });
    expect(requests.map((request) => request.params[0])).toEqual([
      deposit.recipientTokenAccount.toBase58(),
    ]);

    requests = [];
    await client().buildVaultWithdrawal(runtime, {
      providerReference: market.assetMint,
      owner: holder.toBase58(),
      shares: "1",
      minAmountOut: "0.9",
    });
    expect(requests.map((request) => request.params[0])).toEqual([
      withdraw.recipientTokenAccount.toBase58(),
    ]);
  });

  it.each([
    ["an existing", holder],
    ["a missing", newcomer],
  ])("builds exactly the SDK's instructions for %s share account", async (_case, owner) => {
    const plan = await deposit(owner);
    const expected = await sdkDeposit(owner);
    expect(plan.instructions).toEqual(expected.instructions);
    expect(plan.createsShareAccount).toBe(expected.ataIxs.length > 0);

    const exit = await withdrawal(owner);
    expect(exit.instructions).toEqual((await sdkWithdrawal(owner)).instructions);
    await assertFireblocksProposal(plan, owner.toBase58());
    await assertFireblocksProposal(exit, owner.toBase58());
  });

  it("plans the SDK's ATA create when the ATA read fails, as the SDK alone does", async () => {
    inject = failAccountRead(ata(holder, SHARE));
    const plan = await deposit(holder);
    const expected = await sdkDeposit(holder);
    expect(expected.ataIxs).toHaveLength(1);
    expect(plan.instructions).toEqual(expected.instructions);
    expect(plan.createsShareAccount).toBe(true);

    inject = failAccountRead(ata(holder, ASSET));
    const exit = await withdrawal(holder);
    const expectedExit = await sdkWithdrawal(holder);
    expect(expectedExit.ataIxs).toHaveLength(1);
    expect(exit.instructions).toEqual(expectedExit.instructions);
  });

  describe("request budget, real SDK", () => {
    const read = (owner: PublicKey) =>
      client().readVaultPositions(runtime, {
        owner: owner.toBase58(),
        providerReferences: [market.assetMint],
      });

    it("reads a holder in 7 RPC requests and one catalogue read", async () => {
      await read(holder);
      expect(requestCounts()).toEqual({ catalogue: 1, getAccountInfo: 5, getTokenSupply: 2 });
    });

    it("batches both held markets without sharing their liquidity caps", async () => {
      const positions = await client().readVaultPositions(runtime, {
        owner: holder.toBase58(),
        providerReferences: [],
      });
      expect(positions.map((position) => position.providerReference)).toEqual(
        JUPITER_LEND_MARKETS.map((admitted) => admitted.assetMint)
      );
      const usdc = positions.find(
        (position) => position.providerReference === JUPITER_LEND_MARKETS[1].assetMint
      );
      const usdt = positions.find(
        (position) => position.providerReference === JUPITER_LEND_MARKETS[0].assetMint
      );
      expect(usdc?.withdrawableShares).not.toBe(usdt?.withdrawableShares);
      expect(usdt?.withdrawableShares).toBe(usdt?.shares);
      expect(requestCounts()).toEqual({
        catalogue: 1,
        getMultipleAccounts: 1,
        getAccountInfo: 8,
        getTokenSupply: 4,
      });
    });

    it("skips a batched slot the owner has no account for and reads the held market", async () => {
      // This owner holds jlUSDC shares and no jlUSDT account: the batched
      // full-shelf read answers one null slot and one account.
      const owner = new PublicKey("11111111111111111111111111111117");
      const usdc = JUPITER_LEND_MARKETS[1];
      if (!usdc) throw new Error("the USDC market is not admitted");
      chain.set(ata(owner, new PublicKey(usdc.shareMint)).toBase58(), {
        owner: TOKEN_PROGRAM,
        data: tokenAccount(new PublicKey(usdc.shareMint), owner, 2_000_000n),
      });
      const positions = await client().readVaultPositions(runtime, {
        owner: owner.toBase58(),
        providerReferences: [],
      });
      expect(positions.map((position) => position.providerReference)).toEqual([usdc.assetMint]);
      expect(positions[0]).toMatchObject({ shares: "2" });
      // The skipped market's liquidity is never read.
      expect(requestCounts()).toEqual({
        catalogue: 1,
        getMultipleAccounts: 1,
        getAccountInfo: 4,
        getTokenSupply: 2,
      });
    });

    it("rejects a batched slot holding a foreign account instead of reading it", async () => {
      const owner = new PublicKey("11111111111111111111111111111116");
      // The owner's jlUSDT slot holds a token account for the asset mint
      // instead of the receipt mint.
      chain.set(ata(owner, SHARE).toBase58(), {
        owner: TOKEN_PROGRAM,
        data: tokenAccount(ASSET, owner, 5n),
      });
      await expect(
        client().readVaultPositions(runtime, { owner: owner.toBase58(), providerReferences: [] })
      ).rejects.toMatchObject({
        code: "VAULT_UNREADABLE",
        message: `Could not read the Jupiter Lend ${market.symbol} position`,
      });
    });

    it("shares the market reads between holders read together", async () => {
      await Promise.all([holder, ...others].map(read));
      expect(requestCounts()).toEqual({ catalogue: 1, getAccountInfo: 7, getTokenSupply: 2 });
    });

    it("reads an owner without a share account in one request", async () => {
      await expect(read(newcomer)).resolves.toEqual([expect.objectContaining({ shares: "0" })]);
      expect(requestCounts()).toEqual({ catalogue: 0, getAccountInfo: 1 });
    });

    it("quotes a deposit in 2 RPC requests and a withdrawal in 6 plus the catalogue", async () => {
      await client().quoteVaultDeposit(runtime, {
        providerReference: market.assetMint,
        amount: "1000",
      });
      expect(requestCounts()).toEqual({
        catalogue: 0,
        getMultipleAccounts: 1,
        getTokenSupply: 1,
      });

      requests = [];
      await client().quoteVaultWithdrawal(runtime, {
        providerReference: market.assetMint,
        shares: "1000",
      });
      expect(requestCounts()).toEqual({ catalogue: 1, getAccountInfo: 4, getTokenSupply: 2 });
    });

    it.each([
      ["an existing", holder],
      ["a missing", newcomer],
    ])("builds for %s ATA with one request each way", async (_case, owner) => {
      await deposit(owner);
      expect(requestCounts()).toEqual({ catalogue: 0, getAccountInfo: 1 });
      requests = [];
      await withdrawal(owner);
      expect(requestCounts()).toEqual({ catalogue: 0, getAccountInfo: 1 });
    });
  });
});

describe("multi-owner position read, real SDK", () => {
  const foreign = new PublicKey("11111111111111111111111111111118");
  const holding = (owner: PublicKey, providerReference: string = market.assetMint) => ({
    owner: owner.toBase58(),
    providerReference,
  });
  const readForOwners = (holdings: Array<{ owner: string; providerReference: string }>) =>
    client().readVaultPositionsForOwners(runtime, { holdings });

  beforeAll(() => {
    // This owner's jlUSDT slot holds a token account for the asset mint.
    chain.set(ata(foreign, SHARE).toBase58(), {
      owner: TOKEN_PROGRAM,
      data: tokenAccount(ASSET, foreign, 5n),
    });
  });

  it("reads four owners of one market in one account request and one set of market reads", async () => {
    const owners = [holder, ...others, newcomer];
    await readForOwners(owners.map((owner) => holding(owner)));
    expect(requestCounts()).toEqual({
      catalogue: 1,
      getMultipleAccounts: 1,
      getAccountInfo: 4,
      getTokenSupply: 2,
    });
    expect(requests.find((request) => request.method === "getMultipleAccounts")?.params[0]).toEqual(
      owners.map((owner) => ata(owner, SHARE).toBase58())
    );
  });

  it("reads each market's accounting once however many owners hold it", async () => {
    await readForOwners([
      holding(holder),
      holding(holder, JUPITER_LEND_USDC.assetMint),
      ...others.map((owner) => holding(owner)),
      ...others.map((owner) => holding(owner, JUPITER_LEND_USDC.assetMint)),
    ]);
    expect(requestCounts()).toEqual({
      catalogue: 1,
      getMultipleAccounts: 1,
      getAccountInfo: 8,
      getTokenSupply: 4,
    });
  });

  it("reads no accounting for a market whose owners all hold zero shares", async () => {
    await readForOwners([holding(newcomer), holding(holder, JUPITER_LEND_USDC.assetMint)]);
    expect(requestCounts()).toEqual({
      catalogue: 1,
      getMultipleAccounts: 1,
      getAccountInfo: 4,
      getTokenSupply: 2,
    });
    expect(requests.map((request) => request.params[0])).not.toContain(
      lendingAccount(ASSET, SHARE).toBase58()
    );
  });

  it("answers each owner exactly as the single-owner read does", async () => {
    const holdings = [
      holding(holder),
      holding(holder, JUPITER_LEND_USDC.assetMint),
      ...others.map((owner) => holding(owner, JUPITER_LEND_USDC.assetMint)),
      holding(newcomer),
    ];
    const read = await readForOwners(holdings);
    const single = await Promise.all(
      holdings.map(({ owner, providerReference }) =>
        client().readVaultPositions(runtime, { owner, providerReferences: [providerReference] })
      )
    );
    expect(read).toEqual({ snapshots: single.flat(), failures: [] });
    expect(read.snapshots.at(-1)).toEqual({
      providerReference: market.assetMint,
      owner: newcomer.toBase58(),
      cluster: "mainnet-beta",
      shares: "0",
      withdrawableShares: "0",
      tokenValue: "0",
      tokenMint: market.assetMint,
      shareMint: market.shareMint,
    });
  });

  it("rejects only an unknown market or an unreadable share account", async () => {
    const read = await readForOwners([
      holding(holder),
      holding(holder, SOL_MINT),
      holding(foreign),
      holding(newcomer, JUPITER_LEND_USDC.assetMint),
    ]);
    expect(
      read.snapshots.map(({ owner, providerReference, shares }) => [
        owner,
        providerReference,
        shares,
      ])
    ).toEqual([
      [holder.toBase58(), market.assetMint, "1234.56789"],
      [newcomer.toBase58(), JUPITER_LEND_USDC.assetMint, "0"],
    ]);
    expect(read.failures).toEqual([
      {
        owner: holder.toBase58(),
        providerReference: SOL_MINT,
        cause: expect.objectContaining({ code: "BAD_REQUEST" }),
      },
      {
        owner: foreign.toBase58(),
        providerReference: market.assetMint,
        cause: expect.objectContaining({ code: "VAULT_UNREADABLE" }),
      },
    ]);
  });

  it("throws VAULT_UNREADABLE when no holding can be read", async () => {
    await expect(
      readForOwners([holding(foreign), holding(holder, SOL_MINT)])
    ).rejects.toMatchObject({
      code: "VAULT_UNREADABLE",
      message: "Could not read any of 2 requested Jupiter Lend positions",
    });
  });
});

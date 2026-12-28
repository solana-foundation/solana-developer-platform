import { createHash } from "node:crypto";
import {
  assertFireblocksPacketRefusal,
  assertFireblocksPlanSignerRefusal,
  assertFireblocksProposal,
} from "@sdp/custody/testing/fireblocks-proposal";
import type {
  EarnProvenRpcResolver,
  EarnRuntimeContext,
  EarnSwapLeg,
  EarnSwapPort,
  EarnVaultInstruction,
} from "@sdp/earn/types";
import { withMinimumRpcSlot } from "@sdp/rpc/read-context";
import { isTransientRpcError } from "@sdp/rpc/transient";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { type Address, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveHastraAddresses } from "./addresses";
import { HastraVaultDirectClient } from "./client";
import {
  HASTRA_PAR_MINIMUM_ASSETS,
  HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS,
  HASTRA_SWAP_COMPUTE_UNIT_LIMIT,
} from "./constants";
import { SdpHastraError } from "./errors";
import { resetHastraReadCaches } from "./rpc";

const configuredDeployment = HASTRA_DEPLOYMENTS["mainnet-beta"];
if (!configuredDeployment) throw new Error("test premise: Hastra mainnet deployment is configured");
const DEPLOYMENT = configuredDeployment;
const configuredUsdc = wellKnownMint("USDC", "mainnet-beta");
if (!configuredUsdc) throw new Error("test premise: mainnet USDC is configured");
const USDC = configuredUsdc;

const OWNER = "C4XGF8r1gQP7p2PeKcRAFNwGAU1gCxiinRufqddY1m98";
const OWNER_B = "9NVjHr6Zu5UU2oyn5a9jaP4JGPfQgpSTpZAT4o9F9tQD";
const OWNER_C = "9GxTm4nsLus88fhgx3GDq8pADJGU5DnNua1nn8EuC4gh";
const PAYER = "9jQqxu5N6bV1qkh1Yv5F6zSMDNFCV2eqRV8HqvcHhk9V";
const FOREIGN_PROGRAM = "B8FDo5EGA2hZ7YMugcw8wPHUYDBQJfNkEYpduXFLHfdZ";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const CTX: EarnRuntimeContext = { env: {}, environment: "production" };
/** The chain slot every stubbed account read reports. */
const STUB_SLOT = 1_000;

function disc(namespace: "account" | "event" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function key(value: string): Buffer {
  return Buffer.from(getAddressEncoder().encode(address(value)));
}

function u32(value: number): Buffer {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return data;
}

function u64(value: bigint): Buffer {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return data;
}

function i64(value: bigint): Buffer {
  const data = Buffer.alloc(8);
  data.writeBigInt64LE(value);
  return data;
}

function i128(value: bigint): Buffer {
  const data = Buffer.alloc(16);
  data.writeBigUInt64LE(value & ((1n << 64n) - 1n), 0);
  data.writeBigUInt64LE(value >> 64n, 8);
  return data;
}

/** Kit derives PDAs asynchronously, so every address the fixtures use is derived up front. */
const derived = new Map<string, readonly [Address, number]>();

function seedKey(program: string, seeds: readonly (string | Uint8Array)[]): string {
  return [
    program,
    ...seeds.map((seed) => (typeof seed === "string" ? seed : Buffer.from(seed).toString("hex"))),
  ].join("|");
}

async function derive(program: string, ...seeds: (string | Uint8Array)[]): Promise<void> {
  derived.set(
    seedKey(program, seeds),
    await getProgramDerivedAddress({ programAddress: address(program), seeds })
  );
}

function pda(program: string, ...seeds: (string | Uint8Array)[]): readonly [Address, number] {
  const found = derived.get(seedKey(program, seeds));
  if (!found) throw new Error(`test premise: derive ${seedKey(program, seeds)} up front`);
  return found;
}

function ata(owner: string, mint: string): Address {
  return pda(ATA_PROGRAM, key(owner), key(TOKEN_PROGRAM), key(mint))[0];
}

const MINT_PROGRAM = DEPLOYMENT.vaultMintProgramAddress;
const STAKE_PROGRAM = DEPLOYMENT.vaultStakeProgramAddress;
await Promise.all([
  derive(MINT_PROGRAM, "fixture_deposit_vault"),
  derive(MINT_PROGRAM, "fixture_redeem_vault"),
  derive(MINT_PROGRAM, "fixture_moved_redeem_vault"),
  derive(STAKE_PROGRAM, "fixture_stake_vault"),
  derive(MINT_PROGRAM, "config"),
  derive(STAKE_PROGRAM, "stake_config"),
  derive(MINT_PROGRAM, "redemption_request", key(OWNER)),
  derive(STAKE_PROGRAM, "ticket", key(OWNER)),
  ...[USDC, DEPLOYMENT.primeMint, DEPLOYMENT.wYldsMint].map((mint) =>
    derive(ATA_PROGRAM, key(OWNER), key(TOKEN_PROGRAM), key(mint))
  ),
  ...[OWNER_B, OWNER_C].flatMap((owner) =>
    [DEPLOYMENT.primeMint, DEPLOYMENT.wYldsMint].map((mint) =>
      derive(ATA_PROGRAM, key(owner), key(TOKEN_PROGRAM), key(mint))
    )
  ),
]);
await Promise.all([
  derive(MINT_PROGRAM, "vault_token_account_config", key(pda(MINT_PROGRAM, "config")[0])),
  derive(
    STAKE_PROGRAM,
    "stake_vault_token_account_config",
    key(pda(STAKE_PROGRAM, "stake_config")[0])
  ),
  derive(STAKE_PROGRAM, "stake_price_config", key(pda(STAKE_PROGRAM, "stake_config")[0])),
]);
const HASTRA_ADDRESSES = await deriveHastraAddresses(DEPLOYMENT);

interface FixtureAccount {
  data: Buffer;
  executable?: boolean;
  owner: string;
}

function accountWire(account: FixtureAccount | undefined) {
  if (!account) return null;
  return {
    data: [account.data.toString("base64"), "base64"],
    executable: account.executable ?? false,
    owner: account.owner,
    lamports: 1,
  };
}

function mintData(authority: string | null, supply = 0n): Buffer {
  const data = Buffer.alloc(82);
  if (authority) {
    data.writeUInt32LE(1, 0);
    key(authority).copy(data, 4);
  }
  data.writeBigUInt64LE(supply, 36);
  data[44] = 6;
  data[45] = 1;
  return data;
}

function tokenAccountData(
  mint: string,
  owner: string,
  amount = 0n,
  frozen = false,
  delegation?: { delegate: string; amount: bigint }
): Buffer {
  const data = Buffer.alloc(165);
  key(mint).copy(data, 0);
  key(owner).copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  if (delegation) {
    data.writeUInt32LE(1, 72);
    key(delegation.delegate).copy(data, 76);
    data.writeBigUInt64LE(delegation.amount, 121);
  }
  data[108] = frozen ? 2 : 1;
  return data;
}

function fixtureState(options?: { mintPaused?: boolean; stakePaused?: boolean; stale?: boolean }) {
  const addresses = HASTRA_ADDRESSES;
  const mintProgram = DEPLOYMENT.vaultMintProgramAddress;
  const stakeProgram = DEPLOYMENT.vaultStakeProgramAddress;
  const depositVault = pda(mintProgram, "fixture_deposit_vault")[0];
  const redeemVault = pda(mintProgram, "fixture_redeem_vault")[0];
  const stakeVault = pda(stakeProgram, "fixture_stake_vault")[0];
  const depositVaultAuthority = PAYER;
  const [mintConfig, mintConfigBump] = pda(mintProgram, "config");
  const [, mintVaultConfigBump] = pda(mintProgram, "vault_token_account_config", key(mintConfig));
  const [stakeConfig, stakeConfigBump] = pda(stakeProgram, "stake_config");
  const [, stakeVaultConfigBump] = pda(
    stakeProgram,
    "stake_vault_token_account_config",
    key(stakeConfig)
  );
  const [, priceBump] = pda(stakeProgram, "stake_price_config", key(stakeConfig));

  const mintConfigData = Buffer.concat([
    disc("account", "Config"),
    key(USDC),
    key(DEPLOYMENT.wYldsMint),
    u32(0),
    u32(0),
    key(depositVaultAuthority),
    key(redeemVault),
    Buffer.from([mintConfigBump, options?.mintPaused ? 1 : 0]),
    key(stakeProgram),
  ]);
  const stakeConfigData = Buffer.concat([
    disc("account", "StakeConfig"),
    key(DEPLOYMENT.wYldsMint),
    key(DEPLOYMENT.primeMint),
    i64(0n),
    u32(0),
    u32(0),
    Buffer.from([stakeConfigBump, options?.stakePaused ? 1 : 0]),
  ]);
  const price = 1_250_000_000n; // 1 PRIME = 1.25 wYLDS
  const scale = 1_000_000_000n;
  const timestamp = BigInt(Math.floor(Date.now() / 1_000) - (options?.stale ? 7_200 : 0));
  const priceData = Buffer.concat([
    disc("account", "StakePriceConfig"),
    key(FOREIGN_PROGRAM),
    key(PAYER),
    key(OWNER),
    Buffer.alloc(32, 7),
    i128(price),
    u64(scale),
    i64(timestamp),
    i64(3_600n),
    Buffer.from([priceBump]),
  ]);

  const accounts = new Map<string, FixtureAccount>([
    [mintProgram, { data: Buffer.alloc(0), executable: true, owner: LOADER }],
    [stakeProgram, { data: Buffer.alloc(0), executable: true, owner: LOADER }],
    [addresses.mintConfig, { data: mintConfigData, owner: mintProgram }],
    [
      addresses.mintVaultTokenAccountConfig,
      {
        data: Buffer.concat([
          disc("account", "VaultTokenAccountConfig"),
          key(depositVault),
          Buffer.from([mintVaultConfigBump]),
        ]),
        owner: mintProgram,
      },
    ],
    [addresses.stakeConfig, { data: stakeConfigData, owner: stakeProgram }],
    [
      addresses.stakeVaultTokenAccountConfig,
      {
        data: Buffer.concat([
          disc("account", "StakeVaultTokenAccountConfig"),
          key(stakeVault),
          key(addresses.stakeVaultAuthority),
          Buffer.from([stakeVaultConfigBump]),
        ]),
        owner: stakeProgram,
      },
    ],
    [addresses.stakePriceConfig, { data: priceData, owner: stakeProgram }],
    [USDC, { data: mintData(null), owner: TOKEN_PROGRAM }],
    [
      DEPLOYMENT.wYldsMint,
      { data: mintData(addresses.mintAuthority, 10_000_000_000n), owner: TOKEN_PROGRAM },
    ],
    [
      DEPLOYMENT.primeMint,
      { data: mintData(addresses.stakeMintAuthority, 8_000_000_000n), owner: TOKEN_PROGRAM },
    ],
    [
      depositVault,
      {
        data: tokenAccountData(USDC, depositVaultAuthority, 10_000_000_000n),
        owner: TOKEN_PROGRAM,
      },
    ],
    [
      redeemVault,
      {
        data: tokenAccountData(USDC, addresses.redeemVaultAuthority, 10_000_000_000n),
        owner: TOKEN_PROGRAM,
      },
    ],
    [
      stakeVault,
      {
        data: tokenAccountData(
          DEPLOYMENT.wYldsMint,
          addresses.stakeVaultAuthority,
          10_000_000_000n
        ),
        owner: TOKEN_PROGRAM,
      },
    ],
    [
      ata(OWNER, USDC),
      { data: tokenAccountData(USDC, OWNER, 10_000_000_000n), owner: TOKEN_PROGRAM },
    ],
  ]);
  return { accounts, addresses, depositVault, redeemVault, stakeVault, price, scale };
}

function stubRpc(
  accounts: Map<string, FixtureAccount>,
  reuse?: {
    /** Slot of the request address's one history entry. */
    latestSlot: number;
    /** Oldest slot of the 201 recent produced blocks; defaults to 10,000. */
    windowStart?: number;
    /** `getBlocks`' answer, when a test needs a short or odd one. */
    blocks?: number[];
    finalizedRequest?: FixtureAccount;
    lifecycle?: "close" | "unrelated" | "failed" | "missing-err" | "unavailable" | "missing-logs";
  }
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      const context = { slot: STUB_SLOT };
      if (body.method === "getMultipleAccounts") {
        const addresses = body.params[0] as string[];
        return Response.json({
          result: {
            context,
            value: addresses.map((address) => accountWire(accounts.get(address))),
          },
        });
      }
      if (body.method === "getAccountInfo") {
        const address = body.params[0] as string;
        const options = body.params[1] as { commitment?: string } | undefined;
        if (options?.commitment === "finalized" && reuse?.finalizedRequest) {
          return Response.json({ result: { context, value: accountWire(reuse.finalizedRequest) } });
        }
        return Response.json({ result: { context, value: accountWire(accounts.get(address)) } });
      }
      if (body.method === "getMinimumBalanceForRentExemption") {
        // Mainnet's rent parameters: 3480 lamports per byte-year, a 2.0 threshold.
        return Response.json({ result: (Number(body.params[0]) + 128) * 3_480 * 2 });
      }
      if (body.method === "getSignaturesForAddress") {
        const historyEntry = {
          slot: reuse?.latestSlot,
          signature: "prior",
          ...(reuse?.lifecycle === "missing-err"
            ? {}
            : {
                err: reuse?.lifecycle === "failed" ? { InstructionError: [0, "Custom"] } : null,
              }),
        };
        return Response.json({
          result: reuse ? [historyEntry] : [],
        });
      }
      if (body.method === "getTransaction") {
        if (reuse?.lifecycle === "unavailable") {
          return Response.json({ result: null });
        }
        const cancelled = event("RedemptionCancelled", [
          key(OWNER),
          u64(2_000_000_000n),
          key(DEPLOYMENT.wYldsMint),
          key(USDC),
        ]);
        return Response.json({
          result: {
            meta: {
              err: null,
              logMessages:
                reuse?.lifecycle === "missing-logs"
                  ? null
                  : reuse?.lifecycle === "unrelated"
                    ? [
                        `Program ${FOREIGN_PROGRAM} invoke [1]`,
                        `Program ${FOREIGN_PROGRAM} success`,
                      ]
                    : [
                        `Program ${DEPLOYMENT.vaultMintProgramAddress} invoke [1]`,
                        cancelled,
                        `Program ${DEPLOYMENT.vaultMintProgramAddress} success`,
                      ],
            },
          },
        });
      }
      const windowStart = reuse?.windowStart ?? 10_000;
      const blocks =
        reuse?.blocks ??
        Array.from(
          { length: HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS + 1 },
          (_, index) => windowStart + index
        );
      if (body.method === "getSlot") {
        return Response.json({ result: blocks.at(-1) });
      }
      if (body.method === "getBlocks") {
        return Response.json({ result: blocks });
      }
      throw new Error(`unexpected RPC method ${body.method}`);
    })
  );
}

/** The JSON-RPC requests the stubbed fetch received, in order. */
function rpcCalls(): { method: string; params: unknown[] }[] {
  return vi
    .mocked(globalThis.fetch)
    .mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
    );
}

function swapLeg(minOutAmount: string, quotedAmount = minOutAmount): EarnSwapLeg {
  return {
    instructions: [
      {
        programAddress: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
        accounts: [{ address: OWNER, role: 3 }],
        data: "AA==",
      },
    ],
    lookupTableAddresses: ["9xQeWvG816bUx9EPfEZNeXhBCZDxwxVjC9LK9ZQHLuL7"],
    quotedAmount,
    minOutAmount,
    priceImpactPct: "0.001",
    routeLabels: ["Whirlpool"],
  };
}

function makeClient(port: Partial<EarnSwapPort> = {}, rpcUrl = "https://rpc.test") {
  const swapPort: EarnSwapPort = {
    quoteSwap: port.quoteSwap ?? (async () => ({ outAmount: "125", priceImpactPct: "0" })),
    buildSwapLeg: port.buildSwapLeg ?? (async () => swapLeg("120", "125")),
  };
  return new HastraVaultDirectClient(
    async () => rpcUrl,
    (_label, operation) => operation(() => {}),
    () => swapPort
  );
}

function instructionAmount(instruction: EarnVaultInstruction): bigint {
  return Buffer.from(instruction.data, "base64").readBigUInt64LE(8);
}

function event(name: string, fields: Buffer[]): string {
  return `Program data: ${Buffer.concat([disc("event", name), ...fields]).toString("base64")}`;
}

const PRIME_HOLDINGS = [OWNER, OWNER_B, OWNER_C].map((owner) => ({
  owner,
  providerReference: DEPLOYMENT.primeMint,
}));

function withPrimeAndPledgedWyldsAndHeldWylds(fixture: ReturnType<typeof fixtureState>) {
  fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
    owner: TOKEN_PROGRAM,
    data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 100_000_000n),
  });
  fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
    owner: TOKEN_PROGRAM,
    data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_500_000_000n, false, {
      delegate: fixture.addresses.redeemVaultAuthority,
      amount: 2_000_000_000n,
    }),
  });
  fixture.accounts.set(ata(OWNER_B, DEPLOYMENT.wYldsMint), {
    owner: TOKEN_PROGRAM,
    data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER_B, 2_000_000_000n),
  });
  return fixture;
}

beforeEach(() => resetHastraReadCaches());

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Hastra deposit", () => {
  it("quotes and builds one atomic USDC -> wYLDS -> PRIME transaction", async () => {
    const fixture = fixtureState();
    stubRpc(fixture.accounts);
    const client = makeClient();

    await expect(
      client.quoteVaultDeposit(CTX, { providerReference: DEPLOYMENT.primeMint, amount: "100" })
    ).resolves.toEqual({ sharesOut: "80", shareDecimals: 6, blockingIssues: [] });

    const plan = await client.buildVaultDeposit(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      amount: "100.0",
      rentPayer: PAYER,
    });
    expect(plan.cluster).toBe("mainnet-beta");
    expect(plan.assetIdentity).toEqual({ depositTokenMint: USDC, shareMint: DEPLOYMENT.primeMint });
    expect(plan.accepted).toEqual({ amount: "100" });
    await assertFireblocksPlanSignerRefusal(plan, OWNER);
    expect(plan.createsShareAccount).toBe(true);
    expect(plan.instructions.map((ix) => ix.programAddress)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      ATA_PROGRAM,
      ATA_PROGRAM,
      DEPLOYMENT.vaultMintProgramAddress,
      DEPLOYMENT.vaultStakeProgramAddress,
    ]);
    expect(plan.instructions[1]?.accounts[0]).toEqual({ address: PAYER, role: 3 });
    expect(instructionAmount(plan.instructions[3] as EarnVaultInstruction)).toBe(100_000_000n);
    expect(instructionAmount(plan.instructions[4] as EarnVaultInstruction)).toBe(100_000_000n);
  });

  it.each([
    ["missing", "missing_token_account"],
    ["short", "insufficient_balance"],
    ["frozen", undefined],
  ] as const)("distinguishes a %s deposit source on the build read", async (state, kind) => {
    const { accounts } = fixtureState();
    if (state === "missing") accounts.delete(ata(OWNER, USDC));
    else
      accounts.set(ata(OWNER, USDC), {
        data: tokenAccountData(USDC, OWNER, 1n, state === "frozen"),
        owner: TOKEN_PROGRAM,
      });
    stubRpc(accounts);
    await expect(
      makeClient().buildVaultDeposit(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        amount: "100",
      })
    ).rejects.toMatchObject({
      code: "DEPOSIT_REFUSED",
      depositShortfall: kind ? { mint: USDC, kind } : undefined,
    });
  });

  it("refuses a fictional on-chain deposit floor", async () => {
    const client = makeClient();
    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        amount: "100",
        minSharesOut: "79",
      })
    ).rejects.toMatchObject({ code: "DEPOSIT_REFUSED" });
  });

  it("reports provider pauses and stale Chainlink state as quote blockers", async () => {
    const fixture = fixtureState({ mintPaused: true, stakePaused: true, stale: true });
    stubRpc(fixture.accounts);
    const quote = await makeClient().quoteVaultDeposit(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      amount: "100",
    });
    expect(quote.blockingIssues.map((issue) => issue.code)).toEqual([
      "HASTRA_MINT_PAUSED",
      "HASTRA_STAKE_PAUSED",
      "HASTRA_PRICE_STALE",
    ]);
  });
});

describe("Hastra DEX withdrawal", () => {
  it("closes the DEX exit, with no swap quote, while the stake vault is short of wYLDS", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(fixture.stakeVault, {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, fixture.addresses.stakeVaultAuthority, 1n),
    });
    stubRpc(fixture.accounts);
    const quoteSwap = vi.fn();
    const quote = await makeClient({ quoteSwap }).quoteVaultWithdrawal(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      shares: "100",
    });
    expect(quote.blockingIssues).toContainEqual(
      expect.objectContaining({ code: "HASTRA_STAKE_VAULT_SHORT" })
    );
    expect(quoteSwap).not.toHaveBeenCalled();
  });

  it("closes the PRIME par quote, not the held-wYLDS one, while the stake vault is short", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(fixture.stakeVault, {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, fixture.addresses.stakeVaultAuthority, 1n),
    });
    stubRpc(fixture.accounts);
    const client = makeClient();
    const prime = await client.quoteParRedemption(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      shares: "100",
    });
    expect(prime.blockingIssues.map((issue) => issue.code)).toEqual(["HASTRA_STAKE_VAULT_SHORT"]);
    const held = await client.quoteParRedemption(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      intermediateAmount: "100",
    });
    expect(held.blockingIssues).toEqual([]);
  });

  it("redeems PRIME to the exact quoted wYLDS input, then applies an explicit Jupiter floor", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 1_000_000_000n),
    });
    stubRpc(fixture.accounts);
    const quoteSwap = vi.fn(async ({ amount }: { amount: string }) => {
      expect(amount).toBe("125");
      return { outAmount: "124", priceImpactPct: "0.01" };
    });
    const buildSwapLeg = vi.fn(
      async (request: {
        amount: string;
        payer?: string;
        maxAccounts?: number;
        slippageBps: number;
      }) => {
        expect(request).toMatchObject({ amount: "125", payer: PAYER, maxAccounts: 20 });
        expect(request.slippageBps).toBe(322);
        return swapLeg("120.01", "124");
      }
    );
    const client = makeClient({ quoteSwap, buildSwapLeg });

    await expect(
      client.quoteVaultWithdrawal(CTX, { providerReference: DEPLOYMENT.primeMint, shares: "100" })
    ).resolves.toEqual({ assetsOut: "124", assetDecimals: 6, blockingIssues: [] });

    const plan = await client.buildVaultWithdrawal(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "100",
      minAmountOut: "120",
      rentPayer: PAYER,
    });
    expect(plan.instructions.map((ix) => ix.programAddress)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      ATA_PROGRAM,
      ATA_PROGRAM,
      "11111111111111111111111111111111",
      TOKEN_PROGRAM,
      DEPLOYMENT.vaultStakeProgramAddress,
      TOKEN_PROGRAM,
      TOKEN_PROGRAM,
      "11111111111111111111111111111111",
      "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    ]);
    expect(Buffer.from(plan.instructions[0]?.data ?? "", "base64").readUInt32LE(1)).toBe(
      HASTRA_SWAP_COMPUTE_UNIT_LIMIT
    );
    expect(instructionAmount(plan.instructions[5] as EarnVaultInstruction)).toBe(100_000_000n);
    await assertFireblocksPlanSignerRefusal(plan, OWNER);
    const transient = plan.instructions[5]?.accounts[6]?.address;
    expect(transient).toBeTruthy();
    expect(transient).not.toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
    expect(plan.instructions[6]?.accounts.map((account) => account.address)).toEqual([
      transient,
      ata(OWNER, DEPLOYMENT.wYldsMint),
      OWNER,
    ]);
    expect(Buffer.from(plan.instructions[6]?.data ?? "", "base64").readBigUInt64LE(1)).toBe(
      125_000_000n
    );
    expect(Buffer.from(plan.instructions[7]?.data ?? "", "base64")[0]).toBe(9);
    expect(plan.instructions[3]?.accounts[0]?.address).toBe(PAYER);
    expect(plan.instructions[7]?.accounts[1]?.address).toBe(OWNER);
    expect(plan.instructions[8]?.accounts).toEqual([
      { address: OWNER, role: 3 },
      { address: PAYER, role: 1 },
    ]);
    expect(plan.accepted).toEqual({ shares: "100", minAmountOut: "120" });
    expect(plan.lookupTables).toEqual(["9xQeWvG816bUx9EPfEZNeXhBCZDxwxVjC9LK9ZQHLuL7"]);
  });

  it("requires a caller-selected output floor", async () => {
    await expect(
      makeClient().buildVaultWithdrawal(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        shares: "1",
      })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it.each([
    { rentPayer: OWNER, rentRefundTo: PAYER },
    { rentPayer: PAYER, rentRefundTo: OWNER },
  ])(
    "returns new transient rent to $rentPayer despite historical payer metadata",
    async (funding) => {
      const fixture = fixtureState();
      fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
        owner: TOKEN_PROGRAM,
        data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 1_000_000_000n),
      });
      stubRpc(fixture.accounts);
      const plan = await makeClient().buildVaultWithdrawal(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        shares: "100",
        minAmountOut: "120",
        ...funding,
      });
      const system = plan.instructions.filter(
        (ix) => ix.programAddress === "11111111111111111111111111111111"
      );
      const closeAt = plan.instructions.findIndex(
        (ix) => ix.programAddress === TOKEN_PROGRAM && Buffer.from(ix.data, "base64")[0] === 9
      );
      expect(system[0]?.accounts[0]?.address).toBe(funding.rentPayer);
      // The close always pays the owner: Kora cannot price a close to its fee payer of an
      // account the same transaction creates.
      expect(plan.instructions[closeAt]?.accounts[1]?.address).toBe(OWNER);
      if (funding.rentPayer === OWNER) {
        expect(system).toHaveLength(1);
        return;
      }
      const giveBack = plan.instructions[closeAt + 1];
      expect(giveBack?.programAddress).toBe("11111111111111111111111111111111");
      expect(giveBack?.accounts).toEqual([
        { address: OWNER, role: 3 },
        { address: PAYER, role: 1 },
      ]);
      // Exactly the rent the create funded: 165 bytes at mainnet rent, (128 + 165) * 3480 * 2.0.
      expect(Buffer.from(giveBack?.data ?? "", "base64").readBigUInt64LE(4)).toBe(2_039_280n);
    }
  );

  it("refuses when Jupiter cannot guarantee the approved floor", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 1_000_000_000n),
    });
    stubRpc(fixture.accounts);
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "119", priceImpactPct: "0" }),
    });
    await expect(
      client.buildVaultWithdrawal(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        shares: "100",
        minAmountOut: "120",
      })
    ).rejects.toMatchObject({ code: "WITHDRAW_REFUSED" });
  });

  it("passes the swap port's own quote failure through and names only an unusable quote", async () => {
    stubRpc(fixtureState().accounts);
    const reference = { providerReference: DEPLOYMENT.primeMint, shares: "100" };
    const noRoute = new Error("Jupiter could not route this swap");
    await expect(
      makeClient({
        quoteSwap: async () => {
          throw noRoute;
        },
      }).quoteVaultWithdrawal(CTX, reference)
    ).rejects.toBe(noRoute);
    await expect(
      makeClient({
        quoteSwap: async () => ({ outAmount: "not-an-amount", priceImpactPct: "0" }),
      }).quoteVaultWithdrawal(CTX, reference)
    ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
  });

  it("isolates the live redeem output without consuming a pre-existing wYLDS balance", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 1_000_000_000n),
    });
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 1n),
    });
    stubRpc(fixture.accounts);

    const plan = await makeClient().buildVaultWithdrawal(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "100",
      minAmountOut: "120",
    });
    expect(plan.instructions[5]?.accounts[6]?.address).not.toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
    expect(plan.instructions[6]?.accounts[1]?.address).toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
  });
});

describe("Hastra par redemption", () => {
  it("publishes the smallest PRIME amount that produces one wYLDS atom", async () => {
    const fixture = fixtureState();
    stubRpc(fixture.accounts);
    const client = makeClient();
    await expect(
      client.getParRedemptionOptions(CTX, { providerReference: DEPLOYMENT.primeMint })
    ).resolves.toEqual({
      intermediateMint: DEPLOYMENT.wYldsMint,
      assetMint: USDC,
      minimumShares: "0.000001",
      minimumIntermediateAmount: "0.000001",
      shareDecimals: 6,
      assetDecimals: 6,
      cancelable: true,
      operatorSettled: true,
    });
    expect(HASTRA_PAR_MINIMUM_ASSETS).toBe("0.000001");
  });

  it("keeps the options readable for held wYLDS when the PRIME rate is unavailable", async () => {
    const fixture = fixtureState();
    const priceAccount = fixture.accounts.get(fixture.addresses.stakePriceConfig);
    if (!priceAccount) throw new Error("fixture premise");
    // StakePriceConfig: discriminator + four pubkeys, then the i128 price.
    priceAccount.data.fill(0, 136, 152);
    stubRpc(fixture.accounts);
    await expect(
      makeClient().getParRedemptionOptions(CTX, { providerReference: DEPLOYMENT.primeMint })
    ).resolves.toMatchObject({ minimumShares: null, minimumIntermediateAmount: "0.000001" });
  });

  it("quotes par value without enforcing Hastra's off-chain batching threshold", async () => {
    const fixture = fixtureState();
    stubRpc(fixture.accounts);
    const quote = await makeClient().quoteParRedemption(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      shares: "100",
    });
    expect(quote).toMatchObject({
      shares: "100",
      intermediateAmount: "125",
      assets: "125",
      intermediateMint: DEPLOYMENT.wYldsMint,
      assetMint: USDC,
    });
    expect(quote.blockingIssues).toEqual([]);
  });

  it("atomically redeems PRIME to wYLDS and opens the one-per-owner request", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    // Neither owner ATA exists, so the plan creates both: the largest composed shape.
    fixture.accounts.delete(ata(OWNER, USDC));
    stubRpc(fixture.accounts);
    const plan = await makeClient().buildParRedemptionRequest(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
    });
    const request = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
    expect(plan.requestAddress).toBe(request);
    expect(plan.expectedRequest).toEqual({
      shares: "1600",
      intermediateMint: DEPLOYMENT.wYldsMint,
      intermediateAmount: "2000",
      assetMint: USDC,
      assets: "2000",
    });
    expect(plan.instructions.map((ix) => ix.programAddress)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      ATA_PROGRAM,
      ATA_PROGRAM,
      "11111111111111111111111111111111",
      TOKEN_PROGRAM,
      DEPLOYMENT.vaultStakeProgramAddress,
      TOKEN_PROGRAM,
      TOKEN_PROGRAM,
      DEPLOYMENT.vaultMintProgramAddress,
    ]);
    expect(instructionAmount(plan.instructions[5] as EarnVaultInstruction)).toBe(1_600_000_000n);
    expect(instructionAmount(plan.instructions[8] as EarnVaultInstruction)).toBe(2_000_000_000n);
    // This uncompressed composed request fits an ordinary transaction, but not the
    // provider's durable-nonce allowance. Never claim it can reach Fireblocks unchanged.
    await assertFireblocksPacketRefusal(plan, OWNER);
    expect(plan.instructions[5]?.accounts[6]?.address).not.toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
    expect(plan.instructions[6]?.accounts[1]?.address).toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
  });

  it("charges a sponsored rent payer for the creates and pre-funds the owner's request rent", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    stubRpc(fixture.accounts);
    const plan = await makeClient().buildParRedemptionRequest(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
      rentPayer: PAYER,
    });
    // One System transfer of the request account's live rent, sponsor -> owner:
    // the stubbed RPC's mainnet answer for 81 bytes, (128 + 81) * 3480 * 2.0.
    expect(plan.instructions[1]?.programAddress).toBe("11111111111111111111111111111111");
    expect(plan.instructions[1]?.accounts).toEqual([
      { address: PAYER, role: 3 },
      { address: OWNER, role: 1 },
    ]);
    expect(Buffer.from(plan.instructions[1]?.data ?? "", "base64").readBigUInt64LE(4)).toBe(
      1_454_640n
    );
    // The builder-controlled creates and the transient account charge the sponsor...
    // (the missing wYLDS ATA and the transient account; the existing USDC ATA gets no create)...
    expect(plan.instructions[2]?.programAddress).toBe(ATA_PROGRAM);
    expect(plan.instructions[2]?.accounts[0]).toEqual({ address: PAYER, role: 3 });
    expect(plan.instructions[3]?.programAddress).toBe("11111111111111111111111111111111");
    expect(plan.instructions[3]?.accounts[0]).toEqual({ address: PAYER, role: 3 });
    expect(plan.instructions.filter((ix) => ix.programAddress === ATA_PROGRAM)).toHaveLength(1);
    // The transient account closes to the owner, who returns its rent to the sponsor.
    expect(plan.instructions.at(-2)?.accounts).toEqual([
      { address: OWNER, role: 3 },
      { address: PAYER, role: 1 },
    ]);
    expect(plan.instructions.at(-3)?.accounts[1]?.address).toBe(OWNER);
    // ...while the program-hardcoded request payer stays the owner.
    const request = plan.instructions.at(-1);
    expect(request?.accounts[0]).toEqual({ address: OWNER, role: 3 });
    expect(instructionAmount(request as EarnVaultInstruction)).toBe(2_000_000_000n);
  });

  it("delegates only the isolated live output when canonical wYLDS already exists", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 1n),
    });
    stubRpc(fixture.accounts);

    const plan = await makeClient().buildParRedemptionRequest(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
    });
    // Both owner ATAs exist, so the plan creates neither.
    expect(plan.instructions.some((ix) => ix.programAddress === ATA_PROGRAM)).toBe(false);
    expect(plan.instructions[3]?.accounts[6]?.address).not.toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
    expect(plan.instructions[4]?.accounts[1]?.address).toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
    expect(instructionAmount(plan.instructions[6] as EarnVaultInstruction)).toBe(2_000_000_000n);
  });

  it("waits beyond the recent-blockhash window before reusing an owner request PDA", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    // The close at slot 900 is the oldest of the 201 recent blocks: still too recent.
    stubRpc(fixture.accounts, { latestSlot: 900, windowStart: 900 });
    const client = makeClient();
    const input = {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
    };

    await expect(client.buildParRedemptionRequest(CTX, input)).rejects.toMatchObject({
      code: "REDEMPTION_REFUSED",
    });

    // One block later it has left the window, and nothing older is fetched.
    stubRpc(fixture.accounts, { latestSlot: 900, windowStart: 901 });
    await expect(client.buildParRedemptionRequest(CTX, input)).resolves.toMatchObject({
      expectedRequest: { shares: "1600", intermediateAmount: "2000" },
    });
    expect(rpcCalls().some(({ method }) => method === "getTransaction")).toBe(false);
  });

  it("counts produced blocks, not slots, when skipped slots precede the tip", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    const input = { providerReference: DEPLOYMENT.primeMint, owner: OWNER, shares: "1600" };
    // Every other slot skipped: the 201 recent blocks span slots 1000-1400. A close at
    // 1100 is only 151 produced blocks back, though tip - 200 slots (1200) is past it.
    const blocks = Array.from(
      { length: HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS + 1 },
      (_, i) => 1_000 + 2 * i
    );
    stubRpc(fixture.accounts, { latestSlot: 1_100, blocks });
    await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
      /closed too recently/
    );
    // The oldest produced block still counts; the slot before it is outside the window.
    stubRpc(fixture.accounts, { latestSlot: 1_000, blocks });
    await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
      /closed too recently/
    );
    stubRpc(fixture.accounts, { latestSlot: 999, blocks });
    await expect(makeClient().buildParRedemptionRequest(CTX, input)).resolves.toMatchObject({
      expectedRequest: { shares: "1600", intermediateAmount: "2000" },
    });
  });

  it("fails closed when the recent-block window cannot be read", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    const input = { providerReference: DEPLOYMENT.primeMint, owner: OWNER, shares: "1600" };
    const full = Array.from(
      { length: HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS + 1 },
      (_, i) => 800 + i
    );
    for (const blocks of [full.slice(1), [...full].reverse(), [...full.slice(0, -1), 999, 999]]) {
      stubRpc(fixture.accounts, { latestSlot: 900, blocks });
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toMatchObject({
        code: "REQUEST_UNREADABLE",
      });
    }
  });

  it("does not reuse a request while its confirmed close is still awaiting finality", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    stubRpc(fixture.accounts, {
      latestSlot: 900,
      finalizedRequest: {
        owner: DEPLOYMENT.vaultMintProgramAddress,
        data: Buffer.alloc(1),
      },
    });

    await expect(
      makeClient().buildParRedemptionRequest(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        shares: "1600",
      })
    ).rejects.toMatchObject({ code: "REDEMPTION_REFUSED" });
  });

  it("ignores unrelated and failed address-history entries when proving first use", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    const input = {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
    };
    for (const lifecycle of ["unrelated", "failed"] as const) {
      stubRpc(fixture.accounts, { latestSlot: 900, windowStart: 800, lifecycle });
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).resolves.toMatchObject({
        expectedRequest: { shares: "1600", intermediateAmount: "2000" },
      });
    }
  });

  it("fails closed when successful request history cannot be authenticated", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    const input = {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      shares: "1600",
    };
    for (const lifecycle of ["missing-err", "unavailable", "missing-logs"] as const) {
      stubRpc(fixture.accounts, { latestSlot: 900, windowStart: 800, lifecycle });
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toMatchObject({
        code: "REQUEST_UNREADABLE",
      });
    }
  });

  describe("sourced from wYLDS the owner already holds", () => {
    function heldWylds(amount: bigint, frozen = false) {
      const fixture = fixtureState({ stakePaused: true, stale: true });
      fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
        owner: TOKEN_PROGRAM,
        data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, amount, frozen),
      });
      return fixture;
    }
    const input = {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      intermediateAmount: "2000",
    };

    it("quotes par without the stake program's pause or price", async () => {
      stubRpc(heldWylds(2_000_000_000n).accounts);
      const quote = await makeClient().quoteParRedemption(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        intermediateAmount: "2000",
      });
      expect(quote).toMatchObject({
        shares: "0",
        intermediateAmount: "2000",
        assets: "2000",
        intermediateMint: DEPLOYMENT.wYldsMint,
      });
      expect(quote.blockingIssues).toEqual([]);

      stubRpc(fixtureState({ mintPaused: true }).accounts);
      const paused = await makeClient().quoteParRedemption(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        intermediateAmount: "2000",
      });
      expect(paused.blockingIssues.map((issue) => issue.code)).toEqual(["HASTRA_MINT_PAUSED"]);
    });

    it("opens the one-per-owner request over the held wYLDS alone", async () => {
      stubRpc(heldWylds(2_500_000_000n).accounts);
      const plan = await makeClient().buildParRedemptionRequest(CTX, input);
      const request = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
      expect(plan.requestAddress).toBe(request);
      expect(plan.expectedRequest).toEqual({
        shares: "0",
        intermediateMint: DEPLOYMENT.wYldsMint,
        intermediateAmount: "2000",
        assetMint: USDC,
        assets: "2000",
      });
      expect(plan.accepted).toBeUndefined();
      expect(plan.instructions.map((ix) => ix.programAddress)).toEqual([
        "ComputeBudget111111111111111111111111111111",
        DEPLOYMENT.vaultMintProgramAddress,
      ]);
      const requestIx = plan.instructions[1] as EarnVaultInstruction;
      expect(Buffer.from(requestIx.data, "base64").subarray(0, 8)).toEqual(
        disc("global", "request_redeem")
      );
      expect(instructionAmount(requestIx)).toBe(2_000_000_000n);
      expect(requestIx.accounts[1]?.address).toBe(ata(OWNER, DEPLOYMENT.wYldsMint));
      await assertFireblocksProposal(plan, OWNER);
    });

    it("pre-funds the owner's request rent from a sponsor like the PRIME source", async () => {
      stubRpc(heldWylds(2_000_000_000n).accounts);
      const plan = await makeClient().buildParRedemptionRequest(CTX, {
        ...input,
        rentPayer: PAYER,
      });
      expect(plan.instructions[1]?.programAddress).toBe("11111111111111111111111111111111");
      expect(plan.instructions[1]?.accounts).toEqual([
        { address: PAYER, role: 3 },
        { address: OWNER, role: 1 },
      ]);
      expect(plan.instructions.at(-1)?.accounts[0]).toEqual({ address: OWNER, role: 3 });
    });

    it("keeps the one-open-request rule and the reuse cooldown", async () => {
      const open = heldWylds(2_000_000_000n);
      const [request, bump] = pda(
        DEPLOYMENT.vaultMintProgramAddress,
        "redemption_request",
        key(OWNER)
      );
      open.accounts.set(request, {
        owner: DEPLOYMENT.vaultMintProgramAddress,
        data: Buffer.concat([
          disc("account", "RedemptionRequest"),
          key(OWNER),
          u64(1_000_000_000n),
          key(DEPLOYMENT.wYldsMint),
          Buffer.from([bump]),
        ]),
      });
      stubRpc(open.accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
        /already has an open Hastra redemption request/
      );

      stubRpc(heldWylds(2_000_000_000n).accounts, { latestSlot: 900, windowStart: 900 });
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
        /closed too recently/
      );
    });

    it("treats lamports sent to the request PDA as no request", async () => {
      const dusted = heldWylds(2_000_000_000n);
      const request = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
      dusted.accounts.set(request, {
        owner: "11111111111111111111111111111111",
        data: Buffer.alloc(0),
      });
      stubRpc(dusted.accounts);
      const client = makeClient();
      await expect(client.buildParRedemptionRequest(CTX, input)).resolves.toMatchObject({
        requestAddress: request,
      });
      await expect(
        client.readParRedemptionRequest(CTX, {
          providerReference: DEPLOYMENT.primeMint,
          requestAddress: request,
        })
      ).resolves.toEqual({ requestAddress: request, status: "closedOrUnknown", request: null });
      await expect(
        client.buildParRedemptionCancel(CTX, {
          providerReference: DEPLOYMENT.primeMint,
          owner: OWNER,
          requestAddress: request,
        })
      ).rejects.toMatchObject({ code: "WITHDRAWAL_REQUEST_NOT_FOUND" });

      // Only an empty system account is skipped: anything else still decodes.
      dusted.accounts.set(request, {
        owner: "11111111111111111111111111111111",
        data: Buffer.alloc(1),
      });
      stubRpc(dusted.accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
        /already has an open Hastra redemption request/
      );
    });

    it("refuses wYLDS the owner does not hold or cannot move", async () => {
      stubRpc(heldWylds(1_999_999_999n).accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
        /does not hold the requested amount/
      );
      stubRpc(heldWylds(2_000_000_000n, true).accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(/frozen/);
      stubRpc(fixtureState().accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toThrow(
        /does not exist/
      );
    });

    it("stops at vault-mint's own pause", async () => {
      const fixture = fixtureState({ mintPaused: true });
      fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
        owner: TOKEN_PROGRAM,
        data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_000_000_000n),
      });
      stubRpc(fixture.accounts);
      await expect(makeClient().buildParRedemptionRequest(CTX, input)).rejects.toMatchObject({
        code: "REDEMPTION_REFUSED",
      });
    });

    it("takes exactly one source", async () => {
      stubRpc(heldWylds(2_000_000_000n).accounts);
      await expect(
        makeClient().buildParRedemptionRequest(CTX, {
          ...input,
          shares: "1",
        } as unknown as typeof input)
      ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
      await expect(
        makeClient().quoteParRedemption(CTX, {
          providerReference: DEPLOYMENT.primeMint,
        } as unknown as { providerReference: string; intermediateAmount: string })
      ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    });
  });

  it("reads and cancels an open request without applying pause or oracle gates", async () => {
    const fixture = fixtureState({ mintPaused: true, stakePaused: true, stale: true });
    const [request, bump] = pda(
      DEPLOYMENT.vaultMintProgramAddress,
      "redemption_request",
      key(OWNER)
    );
    fixture.accounts.set(request, {
      owner: DEPLOYMENT.vaultMintProgramAddress,
      data: Buffer.concat([
        disc("account", "RedemptionRequest"),
        key(OWNER),
        u64(2_000_000_000n),
        key(DEPLOYMENT.wYldsMint),
        Buffer.from([bump]),
      ]),
    });
    stubRpc(fixture.accounts);
    const client = makeClient();
    await expect(
      client.readParRedemptionRequest(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        requestAddress: request,
      })
    ).resolves.toMatchObject({
      status: "pending",
      request: { owner: OWNER, intermediateAmount: "2000" },
    });
    const cancel = await client.buildParRedemptionCancel(CTX, {
      providerReference: DEPLOYMENT.primeMint,
      owner: OWNER,
      requestAddress: request,
    });
    expect(cancel.instructions.map((ix) => ix.programAddress)).toEqual([
      ATA_PROGRAM,
      DEPLOYMENT.vaultMintProgramAddress,
    ]);
    expect(Buffer.from(cancel.instructions[1]?.data ?? "", "base64").subarray(0, 8)).toEqual(
      disc("global", "cancel_redeem")
    );
  });

  it("accepts only lifecycle events emitted in the pinned vault-mint invocation", async () => {
    const request = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
    const requested = event("RedemptionRequested", [
      key(OWNER),
      u64(2_000_000_000n),
      key(USDC),
      key(DEPLOYMENT.wYldsMint),
    ]);
    const fulfilled = event("RedeemCompleted", [
      key(OWNER),
      key(PAYER),
      u64(2_000_000_000n),
      key(DEPLOYMENT.wYldsMint),
      key(USDC),
    ]);
    const logs = [
      `Program ${FOREIGN_PROGRAM} invoke [1]`,
      requested,
      `Program ${FOREIGN_PROGRAM} success`,
      `Program ${DEPLOYMENT.vaultMintProgramAddress} invoke [1]`,
      requested,
      `Program ${FOREIGN_PROGRAM} invoke [2]`,
      fulfilled,
      `Program ${FOREIGN_PROGRAM} success`,
      fulfilled,
      `Program ${DEPLOYMENT.vaultMintProgramAddress} success`,
    ];
    await expect(
      makeClient().decodeParRedemptionLifecycleEvents(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        requestAddress: request,
        logs,
        blockTime: "1800000100",
        shareDecimals: 6,
        assetDecimals: 6,
      })
    ).resolves.toEqual([
      {
        kind: "redemptionRequested",
        requestAddress: request,
        owner: OWNER,
        intermediateMint: DEPLOYMENT.wYldsMint,
        intermediateAmount: "2000",
        occurredAt: "1800000100",
      },
      {
        kind: "redemptionFulfilled",
        requestAddress: request,
        owner: OWNER,
        intermediateMint: DEPLOYMENT.wYldsMint,
        intermediateAmount: "2000",
        assetsPaid: "2000",
        occurredAt: "1800000100",
      },
    ]);
  });

  it("decodes cancellation and refuses to invent a timestamp for a real event", async () => {
    const request = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
    const cancelled = event("RedemptionCancelled", [
      key(OWNER),
      u64(50_000_000n),
      key(DEPLOYMENT.wYldsMint),
      key(USDC),
    ]);
    const logs = [
      `Program ${DEPLOYMENT.vaultMintProgramAddress} invoke [1]`,
      cancelled,
      `Program ${DEPLOYMENT.vaultMintProgramAddress} success`,
    ];
    const input = {
      providerReference: DEPLOYMENT.primeMint,
      requestAddress: request,
      logs,
      blockTime: "1800000200",
      shareDecimals: 6,
      assetDecimals: 6,
    } as const;
    await expect(makeClient().decodeParRedemptionLifecycleEvents(CTX, input)).resolves.toEqual([
      {
        kind: "redemptionCancelled",
        requestAddress: request,
        owner: OWNER,
        intermediateMint: DEPLOYMENT.wYldsMint,
        intermediateAmount: "50",
        occurredAt: "1800000200",
      },
    ]);
    await expect(
      makeClient().decodeParRedemptionLifecycleEvents(CTX, { ...input, blockTime: null })
    ).rejects.toMatchObject({ code: "REQUEST_UNREADABLE" });
  });
});

describe("Hastra positions and deployment guardrails", () => {
  it("reads the canonical PRIME account and values it at Hastra's par rate", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 100_000_000n),
    });
    stubRpc(fixture.accounts);
    await expect(
      makeClient().readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
    ).resolves.toEqual([
      {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        cluster: "mainnet-beta",
        shares: "100",
        withdrawableShares: "100",
        tokenValue: "125",
        tokenMint: USDC,
        shareMint: DEPLOYMENT.primeMint,
      },
    ]);
  });

  it("reports as withdrawable only the PRIME the stake vault can redeem now", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 100_000_000n),
    });
    // 50 wYLDS at 1.25 wYLDS per PRIME redeems exactly 40 PRIME.
    fixture.accounts.set(fixture.stakeVault, {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(
        DEPLOYMENT.wYldsMint,
        fixture.addresses.stakeVaultAuthority,
        50_000_000n
      ),
    });
    stubRpc(fixture.accounts);
    const [position] = await makeClient().readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [],
    });
    expect(position).toMatchObject({ shares: "100", withdrawableShares: "40", tokenValue: "125" });
  });

  it("keeps PRIME holdings without a value while Hastra's oracle is reset", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 100_000_000n),
    });
    const price = fixture.accounts.get(fixture.addresses.stakePriceConfig);
    if (!price) throw new Error("test premise: Hastra price config exists");
    // update_price_config clears both fields until the next verified report.
    price.data.fill(0, 136, 152);
    price.data.fill(0, 160, 168);
    stubRpc(fixture.accounts);
    const [position] = await makeClient().readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [],
    });
    expect(position).toMatchObject({ shares: "100", withdrawableShares: "100" });
    expect(position?.tokenValue).toBeUndefined();
  });

  it("keeps a known zero PRIME value and held wYLDS while Hastra's oracle is reset", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_000_000n),
    });
    const price = fixture.accounts.get(fixture.addresses.stakePriceConfig);
    if (!price) throw new Error("test premise: Hastra price config exists");
    price.data.fill(0, 136, 152);
    price.data.fill(0, 160, 168);
    stubRpc(fixture.accounts);
    const [position] = await makeClient().readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [],
    });
    expect(position).toMatchObject({
      shares: "0",
      tokenValue: "0",
      parIntermediate: { amount: "2", tokenValue: "2" },
    });
  });

  it("keeps frozen PRIME in holdings without claiming it is withdrawable", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 100_000_000n, true),
    });
    stubRpc(fixture.accounts);
    const [position] = await makeClient().readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [DEPLOYMENT.primeMint],
    });
    expect(position).toMatchObject({ shares: "100", withdrawableShares: "0", tokenValue: "125" });
  });

  it("keeps a cancelled request's wYLDS on the position after its PRIME is gone", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 0n),
    });
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_000_000_000n),
    });
    stubRpc(fixture.accounts);
    await expect(
      makeClient().readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
    ).resolves.toEqual([
      {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        cluster: "mainnet-beta",
        shares: "0",
        withdrawableShares: "0",
        tokenValue: "0",
        tokenMint: USDC,
        shareMint: DEPLOYMENT.primeMint,
        parIntermediate: {
          mint: DEPLOYMENT.wYldsMint,
          amount: "2000",
          withdrawableAmount: "2000",
          tokenValue: "2000",
        },
      },
    ]);
  });

  it("leaves wYLDS delegated to an open request out of the residual", async () => {
    const fixture = fixtureState();
    const delegated = (amount: bigint) =>
      tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_500_000_000n, false, {
        delegate: fixture.addresses.redeemVaultAuthority,
        amount,
      });
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: delegated(2_000_000_000n),
    });
    stubRpc(fixture.accounts);
    const client = makeClient();
    const [position] = await client.readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [DEPLOYMENT.primeMint],
    });
    expect(position?.parIntermediate).toMatchObject({ amount: "500", withdrawableAmount: "500" });

    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: delegated(2_500_000_000n),
    });
    await expect(
      client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
    ).resolves.toEqual([]);

    // Only Hastra's redeem authority marks wYLDS as pledged to a request.
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_500_000_000n, false, {
        delegate: PAYER,
        amount: 2_500_000_000n,
      }),
    });
    const [foreign] = await client.readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [DEPLOYMENT.primeMint],
    });
    expect(foreign?.parIntermediate).toMatchObject({ amount: "2500" });
  });

  it("keeps frozen wYLDS in the holding without claiming it is redeemable", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 2_000_000_000n, true),
    });
    stubRpc(fixture.accounts);
    const [position] = await makeClient().readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [],
    });
    expect(position?.parIntermediate).toEqual({
      mint: DEPLOYMENT.wYldsMint,
      amount: "2000",
      withdrawableAmount: "0",
      tokenValue: "2000",
    });
  });

  it("fails closed in sandbox because Hastra has no verified devnet deployment", async () => {
    await expect(
      makeClient().readVaultPositions(
        { env: {}, environment: "sandbox" },
        { owner: OWNER, providerReferences: [] }
      )
    ).rejects.toMatchObject({ code: "DEPLOYMENT_NOT_CONFIGURED" });
  });

  it("rejects live config identity drift before emitting instructions", async () => {
    const fixture = fixtureState();
    const configAccount = fixture.accounts.get(fixture.addresses.mintConfig);
    if (!configAccount) throw new Error("fixture premise");
    key(DEPLOYMENT.primeMint).copy(configAccount.data, 8); // corrupt configured USDC mint
    stubRpc(fixture.accounts);
    await expect(
      makeClient().buildVaultDeposit(CTX, {
        providerReference: DEPLOYMENT.primeMint,
        owner: OWNER,
        amount: "100",
      })
    ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
  });
});

describe("Hastra multi-owner positions", () => {
  it("answers each owner as the single read does, a wallet with no accounts as zero shares", async () => {
    stubRpc(withPrimeAndPledgedWyldsAndHeldWylds(fixtureState()).accounts);
    const client = makeClient();
    const read = await client.readVaultPositionsForOwners(CTX, { holdings: PRIME_HOLDINGS });
    const single = await Promise.all(
      PRIME_HOLDINGS.map(({ owner, providerReference }) =>
        client.readVaultPositions(CTX, { owner, providerReferences: [providerReference] })
      )
    );

    expect(read).toEqual({ snapshots: single.flat(), failures: [] });
    expect(read.snapshots).toMatchObject([
      {
        owner: OWNER,
        shares: "100",
        withdrawableShares: "100",
        tokenValue: "125",
        parIntermediate: { amount: "500", withdrawableAmount: "500", tokenValue: "500" },
      },
      { owner: OWNER_B, shares: "0", tokenValue: "0", parIntermediate: { amount: "2000" } },
      { owner: OWNER_C, shares: "0", withdrawableShares: "0", tokenValue: "0" },
    ]);
  });

  it("fails only the holdings it cannot read and returns the rest", async () => {
    const fixture = withPrimeAndPledgedWyldsAndHeldWylds(fixtureState());
    fixture.accounts.set(ata(OWNER_C, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 1_000_000n),
    });
    stubRpc(fixture.accounts);

    const read = await makeClient().readVaultPositionsForOwners(CTX, {
      holdings: [
        { owner: OWNER, providerReference: DEPLOYMENT.primeMint },
        { owner: OWNER_B, providerReference: DEPLOYMENT.wYldsMint },
        { owner: "not-an-address", providerReference: DEPLOYMENT.primeMint },
        { owner: OWNER_C, providerReference: DEPLOYMENT.primeMint },
      ],
    });

    expect(read.snapshots).toMatchObject([{ owner: OWNER, shares: "100" }]);
    expect(read.failures).toMatchObject([
      {
        owner: OWNER_B,
        providerReference: DEPLOYMENT.wYldsMint,
        cause: { code: "UNSUPPORTED_VAULT" },
      },
      {
        owner: "not-an-address",
        providerReference: DEPLOYMENT.primeMint,
        cause: { code: "POSITION_UNREADABLE" },
      },
      {
        owner: OWNER_C,
        providerReference: DEPLOYMENT.primeMint,
        cause: { code: "PROGRAM_MISMATCH" },
      },
    ]);
  });

  it("throws POSITION_UNREADABLE when no holding can be read", async () => {
    stubRpc(fixtureState().accounts);
    const read = makeClient().readVaultPositionsForOwners(CTX, {
      holdings: [{ owner: OWNER, providerReference: DEPLOYMENT.wYldsMint }],
    });

    await expect(read).rejects.toBeInstanceOf(SdpHastraError);
    await expect(read).rejects.toMatchObject({ code: "POSITION_UNREADABLE" });
  });

  it.each([
    {
      outage: "a rate limit",
      answer: () => new Response("rate limited", { status: 429 }),
      message: "The Solana RPC answered HTTP 429 while reading Hastra accounts.",
    },
    {
      outage: "an unhealthy node",
      answer: () => Response.json({ error: { code: -32005, message: "Node is unhealthy" } }),
      message: "The Solana RPC returned an error while reading Hastra accounts.",
    },
  ])(
    "keeps $outage recognisable as transient under its own message",
    async ({ answer, message }) => {
      vi.stubGlobal("fetch", async () => answer());
      const causes: Error[] = [];
      let cause: unknown = await makeClient()
        .readVaultPositionsForOwners(CTX, { holdings: PRIME_HOLDINGS })
        .catch((error: unknown) => error);
      while (cause instanceof Error) {
        causes.push(cause);
        cause = cause.cause;
      }

      expect(causes.map((error) => error.message)).toContain(message);
      expect(causes.some(isTransientRpcError)).toBe(true);
    }
  );

  it("answers an empty holdings list without resolving an endpoint or sending a request", async () => {
    stubRpc(fixtureState().accounts);
    const resolveRpcUrl = vi.fn<EarnProvenRpcResolver>(async () => "https://rpc.test");
    const client = new HastraVaultDirectClient(
      resolveRpcUrl,
      (_label, operation) => operation(() => {}),
      () => {
        throw new Error("test premise: the read needs no swap port");
      }
    );

    await expect(client.readVaultPositionsForOwners(CTX, { holdings: [] })).resolves.toEqual({
      snapshots: [],
      failures: [],
    });
    expect(resolveRpcUrl).not.toHaveBeenCalled();
    expect(rpcCalls()).toEqual([]);
  });
});

describe("Hastra RPC budget", () => {
  const REQUEST = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER))[0];
  const REQUEST_PDA = REQUEST;
  const TICKET = pda(DEPLOYMENT.vaultStakeProgramAddress, "ticket", key(OWNER))[0];
  /** A first request: no address history, so no block window is read. */
  const REUSE_PROOF = [
    `getAccountInfo ${REQUEST_PDA} finalized`,
    `getSignaturesForAddress ${REQUEST_PDA} finalized`,
  ];
  const reference = { providerReference: DEPLOYMENT.primeMint };
  const sharesParRequest = { ...reference, owner: OWNER, shares: "1600", rentPayer: PAYER };
  const dexExit = { ...reference, owner: OWNER, shares: "100", minAmountOut: "120" };

  function withPrime(fixture: ReturnType<typeof fixtureState>) {
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.primeMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.primeMint, OWNER, 2_000_000_000n),
    });
    return fixture;
  }

  function withOpenRequest(fixture: ReturnType<typeof fixtureState>): string {
    const [, bump] = pda(DEPLOYMENT.vaultMintProgramAddress, "redemption_request", key(OWNER));
    fixture.accounts.set(REQUEST_PDA, {
      owner: DEPLOYMENT.vaultMintProgramAddress,
      data: Buffer.concat([
        disc("account", "RedemptionRequest"),
        key(OWNER),
        u64(2_000_000_000n),
        key(DEPLOYMENT.wYldsMint),
        Buffer.from([bump]),
      ]),
    });
    return REQUEST_PDA;
  }

  function identity(fixture: ReturnType<typeof fixtureState>): string[] {
    const { addresses } = fixture;
    return [
      DEPLOYMENT.vaultMintProgramAddress,
      DEPLOYMENT.vaultStakeProgramAddress,
      addresses.mintConfig,
      addresses.mintVaultTokenAccountConfig,
      addresses.stakeConfig,
      addresses.stakeVaultTokenAccountConfig,
      addresses.stakePriceConfig,
      USDC,
      DEPLOYMENT.wYldsMint,
      DEPLOYMENT.primeMint,
    ];
  }

  function vaults(fixture: ReturnType<typeof fixtureState>): string[] {
    return [fixture.depositVault, fixture.redeemVault, fixture.stakeVault];
  }

  const ownerTokenAccounts = [
    ata(OWNER, DEPLOYMENT.wYldsMint),
    ata(OWNER, DEPLOYMENT.primeMint),
    ata(OWNER, USDC),
  ];

  /** Each request: a `getMultipleAccounts`'s accounts, else its method and target. */
  function requests(): unknown[] {
    return rpcCalls().map(({ method, params }) => {
      if (method === "getMultipleAccounts") return params[0];
      if (method === "getSlot") return "getSlot finalized";
      if (method === "getBlocks") return `getBlocks ${String(params[0])}..${String(params[1])}`;
      const options = params[1] as { commitment?: string } | undefined;
      return `${method} ${String(params[0])}${options?.commitment === "finalized" ? " finalized" : ""}`;
    });
  }

  /** Answers HTTP 429 to every request that reads `address`, the way one read failed at f00e234ee. */
  function failReadsOf(address: string): void {
    const stub = vi.mocked(globalThis.fetch);
    const healthy = stub.getMockImplementation();
    if (!healthy) throw new Error("test premise: stubRpc installs the stub first");
    stub.mockImplementation(async (url, init) => {
      const { method, params } = JSON.parse(String(init?.body)) as {
        method: string;
        params: unknown[];
      };
      const reads =
        method === "getMultipleAccounts"
          ? (params[0] as string[]).includes(address)
          : method === "getAccountInfo" && params[0] === address;
      return reads ? new Response("rate limited", { status: 429 }) : healthy(url, init);
    });
  }

  /** Answers HTTP 429 wherever `fails(method, n)` holds; n counts that method's requests from 1. */
  function rateLimit(fails: (method: string, n: number) => boolean): void {
    const stub = vi.mocked(globalThis.fetch);
    const healthy = stub.getMockImplementation();
    if (!healthy) throw new Error("test premise: stubRpc installs the stub first");
    const seen = new Map<string, number>();
    stub.mockImplementation(async (url, init) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      const n = (seen.get(method) ?? 0) + 1;
      seen.set(method, n);
      return fails(method, n) ? new Response("rate limited", { status: 429 }) : healthy(url, init);
    });
  }

  it("reads a position in three requests cold, then two once the vaults are remembered", async () => {
    const fixture = withPrime(fixtureState());
    const read = () =>
      makeClient().readVaultPositions(CTX, {
        owner: OWNER,
        providerReferences: [DEPLOYMENT.primeMint],
      });
    const ownerShares = [ata(OWNER, DEPLOYMENT.primeMint), ata(OWNER, DEPLOYMENT.wYldsMint)];

    stubRpc(fixture.accounts);
    const cold = await read();
    expect(requests()).toEqual([identity(fixture), vaults(fixture), ownerShares]);

    stubRpc(fixture.accounts);
    await expect(read()).resolves.toEqual(cold);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture)], ownerShares]);
  });

  it("reads many owners with the state once and one request for all their accounts, cold and warm", async () => {
    const fixture = withPrimeAndPledgedWyldsAndHeldWylds(fixtureState());
    const read = () => makeClient().readVaultPositionsForOwners(CTX, { holdings: PRIME_HOLDINGS });
    const ownerAccounts = [OWNER, OWNER_B, OWNER_C].flatMap((owner) => [
      ata(owner, DEPLOYMENT.primeMint),
      ata(owner, DEPLOYMENT.wYldsMint),
    ]);

    stubRpc(fixture.accounts);
    const cold = await read();
    expect(requests()).toEqual([identity(fixture), vaults(fixture), ownerAccounts]);

    stubRpc(fixture.accounts);
    await expect(read()).resolves.toEqual(cold);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture)], ownerAccounts]);
  });

  it("scopes every position request to the minimum slot, cold and warm", async () => {
    stubRpc(withPrime(fixtureState()).accounts);
    const scoped = () =>
      withMinimumRpcSlot(STUB_SLOT, () =>
        makeClient().readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
      );
    await scoped();
    await scoped();
    const calls = rpcCalls();
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.params[1]).toMatchObject({ commitment: "confirmed", minContextSlot: STUB_SLOT });
    }
  });

  it("re-reads only a vault the live config moved, then remembers the new one", async () => {
    const fixture = fixtureState();
    const options = () => makeClient().getParRedemptionOptions(CTX, reference);
    stubRpc(fixture.accounts);
    const before = await options();

    const moved = pda(DEPLOYMENT.vaultMintProgramAddress, "fixture_moved_redeem_vault")[0];
    const redeemVault = fixture.accounts.get(fixture.redeemVault);
    const mintConfig = fixture.accounts.get(fixture.addresses.mintConfig);
    if (!redeemVault || !mintConfig) throw new Error("fixture premise");
    fixture.accounts.set(moved, redeemVault);
    fixture.accounts.delete(fixture.redeemVault);
    // Config.redeem_vault follows the discriminator, two mints, two empty
    // administrator vectors and the vault authority.
    key(moved).copy(mintConfig.data, 112);

    stubRpc(fixture.accounts);
    await expect(options()).resolves.toEqual(before);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture)], [moved]]);

    stubRpc(fixture.accounts);
    await options();
    expect(requests()).toEqual([
      [...identity(fixture), fixture.depositVault, moved, fixture.stakeVault],
    ]);
  });

  it("refuses vault token-account drift on reads as well as builds", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(fixture.stakeVault, {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(USDC, fixture.addresses.stakeVaultAuthority),
    });
    const drift = {
      code: "PROGRAM_MISMATCH",
      message: "Hastra wYLDS stake vault has an unexpected mint or authority.",
    };
    stubRpc(fixture.accounts);
    await expect(
      makeClient().readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
    ).rejects.toMatchObject(drift);
    await expect(makeClient().getParRedemptionOptions(CTX, reference)).rejects.toMatchObject(drift);
    await expect(
      makeClient().readParRedemptionRequest(CTX, {
        ...reference,
        requestAddress: withOpenRequest(fixture),
      })
    ).rejects.toMatchObject(drift);
  });

  it("reads options and quotes in one request and polls a request in two", async () => {
    const fixture = fixtureState();
    const requestAddress = withOpenRequest(fixture);
    const client = makeClient();
    stubRpc(fixture.accounts);
    await client.getParRedemptionOptions(CTX, reference);
    expect(requests()).toEqual([identity(fixture), vaults(fixture)]);

    stubRpc(fixture.accounts);
    await client.getParRedemptionOptions(CTX, reference);
    await client.quoteParRedemption(CTX, { ...reference, shares: "1600" });
    await client.quoteVaultDeposit(CTX, { ...reference, amount: "100" });
    await expect(
      client.readParRedemptionRequest(CTX, { ...reference, requestAddress })
    ).resolves.toMatchObject({ status: "pending", request: { intermediateAmount: "2000" } });
    const state = [...identity(fixture), ...vaults(fixture)];
    expect(requests()).toEqual([state, state, state, state, `getAccountInfo ${requestAddress}`]);
  });

  it("refuses the poll on identity drift after the identity request alone", async () => {
    const fixture = fixtureState();
    const requestAddress = withOpenRequest(fixture);
    const configAccount = fixture.accounts.get(fixture.addresses.mintConfig);
    if (!configAccount) throw new Error("fixture premise");
    key(DEPLOYMENT.primeMint).copy(configAccount.data, 8);
    stubRpc(fixture.accounts);
    await expect(
      makeClient().readParRedemptionRequest(CTX, { ...reference, requestAddress })
    ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
    expect(requests()).toEqual([identity(fixture)]);
  });

  it("builds a deposit in one request once the vaults are remembered", async () => {
    const fixture = fixtureState();
    const owned = [
      ata(OWNER, USDC),
      ata(OWNER, DEPLOYMENT.wYldsMint),
      ata(OWNER, DEPLOYMENT.primeMint),
    ];
    const build = () =>
      makeClient().buildVaultDeposit(CTX, { ...reference, owner: OWNER, amount: "100" });
    stubRpc(fixture.accounts);
    const cold = await build();
    expect(requests()).toEqual([[...identity(fixture), ...owned], vaults(fixture)]);

    stubRpc(fixture.accounts);
    await expect(build()).resolves.toEqual(cold);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture), ...owned]]);
  });

  it("builds the DEX exit in three requests cold, then one once vaults and rent are known", async () => {
    const fixture = withPrime(fixtureState());
    const owned = [...ownerTokenAccounts, TICKET];
    stubRpc(fixture.accounts);
    await makeClient().buildVaultWithdrawal(CTX, dexExit);
    expect(requests()).toEqual([
      [...identity(fixture), ...owned],
      vaults(fixture),
      "getMinimumBalanceForRentExemption 165",
    ]);

    stubRpc(fixture.accounts);
    const plan = await makeClient().buildVaultWithdrawal(CTX, dexExit);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture), ...owned]]);
    // The cached rent still funds the transient account: (128 + 165) * 3480 * 2.0.
    // CreateAccountWithSeed data: u32 tag, base, u64-prefixed seed, then lamports.
    const create = plan.instructions[3];
    expect(create?.programAddress).toBe("11111111111111111111111111111111");
    const data = Buffer.from(create?.data ?? "", "base64");
    expect(data.readBigUInt64LE(44 + Number(data.readBigUInt64LE(36)))).toBe(2_039_280n);
  });

  it("builds a first sponsored PRIME par request in six requests cold, three once vaults and rent are known", async () => {
    const fixture = withPrime(fixtureState());
    const owned = [...ownerTokenAccounts, TICKET];
    stubRpc(fixture.accounts);
    await makeClient().buildParRedemptionRequest(CTX, sharesParRequest);
    expect(requests()).toEqual([
      [...identity(fixture), ...owned],
      vaults(fixture),
      ...REUSE_PROOF,
      "getMinimumBalanceForRentExemption 81",
      "getMinimumBalanceForRentExemption 165",
    ]);

    stubRpc(fixture.accounts);
    const plan = await makeClient().buildParRedemptionRequest(CTX, sharesParRequest);
    expect(requests()).toEqual([
      [...identity(fixture), ...vaults(fixture), ...owned],
      ...REUSE_PROOF,
    ]);
    // The cached request rent still pre-funds the owner: (128 + 81) * 3480 * 2.0.
    expect(Buffer.from(plan.instructions[1]?.data ?? "", "base64").readBigUInt64LE(4)).toBe(
      1_454_640n
    );
  });

  it("asks for no rent and no ticket on a wallet-paid held-wYLDS par request", async () => {
    const fixture = fixtureState();
    fixture.accounts.set(ata(OWNER, DEPLOYMENT.wYldsMint), {
      owner: TOKEN_PROGRAM,
      data: tokenAccountData(DEPLOYMENT.wYldsMint, OWNER, 3_000_000_000n),
    });
    stubRpc(fixture.accounts);
    await makeClient().buildParRedemptionRequest(CTX, {
      ...reference,
      owner: OWNER,
      intermediateAmount: "1",
    });
    expect(requests()).toEqual([
      [...identity(fixture), ...ownerTokenAccounts],
      vaults(fixture),
      ...REUSE_PROOF,
    ]);
  });

  it("sends the reuse proof and rent only once every check before them passes", async () => {
    const owned = [...ownerTokenAccounts, TICKET];
    const paused = withPrime(fixtureState({ mintPaused: true }));
    stubRpc(paused.accounts);
    await expect(
      makeClient().buildParRedemptionRequest(CTX, sharesParRequest)
    ).rejects.toMatchObject({ code: "REDEMPTION_REFUSED" });
    expect(requests()).toEqual([[...identity(paused), ...owned], vaults(paused)]);

    const open = withPrime(fixtureState());
    withOpenRequest(open);
    stubRpc(open.accounts);
    await expect(makeClient().buildParRedemptionRequest(CTX, sharesParRequest)).rejects.toThrow(
      /already has an open Hastra redemption request/
    );
    const state = [...identity(open), ...vaults(open), ...owned];
    expect(requests()).toEqual([state, REUSE_PROOF[0]]);

    stubRpc(withPrime(fixtureState()).accounts, { latestSlot: 900, windowStart: 900 });
    await expect(makeClient().buildParRedemptionRequest(CTX, sharesParRequest)).rejects.toThrow(
      /closed too recently/
    );
    expect(requests()).toEqual([
      state,
      ...REUSE_PROOF,
      "getSlot finalized",
      "getBlocks 0..1100",
      "getTransaction prior finalized",
    ]);

    resetHastraReadCaches();
    const drifted = withPrime(fixtureState());
    const configAccount = drifted.accounts.get(drifted.addresses.mintConfig);
    if (!configAccount) throw new Error("fixture premise");
    key(DEPLOYMENT.primeMint).copy(configAccount.data, 8);
    stubRpc(drifted.accounts);
    await expect(
      makeClient().buildParRedemptionRequest(CTX, sharesParRequest)
    ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
    expect(requests()).toEqual([[...identity(drifted), ...owned]]);
  });

  it("cancels in two requests over one round trip once the vaults are remembered", async () => {
    const fixture = fixtureState();
    const requestAddress = withOpenRequest(fixture);
    const cancel = () =>
      makeClient().buildParRedemptionCancel(CTX, { ...reference, owner: OWNER, requestAddress });
    const requestRead = [requestAddress, ata(OWNER, DEPLOYMENT.wYldsMint)];
    stubRpc(fixture.accounts);
    const cold = await cancel();
    expect(requests()).toEqual([identity(fixture), requestRead, vaults(fixture)]);

    stubRpc(fixture.accounts);
    await expect(cancel()).resolves.toEqual(cold);
    expect(requests()).toEqual([[...identity(fixture), ...vaults(fixture)], requestRead]);
  });

  it("fails a full outage with PROGRAM_MISMATCH, as the identity read always did", async () => {
    const fixture = withPrime(fixtureState());
    const requestAddress = withOpenRequest(fixture);
    const outage = {
      code: "PROGRAM_MISMATCH",
      message: "The Solana RPC answered HTTP 429 while reading Hastra accounts.",
    };
    stubRpc(fixture.accounts);
    await makeClient().getParRedemptionOptions(CTX, reference);
    for (const remembered of [true, false]) {
      if (!remembered) resetHastraReadCaches();
      stubRpc(fixture.accounts);
      rateLimit(() => true);
      const client = makeClient();
      await expect(
        client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })
      ).rejects.toMatchObject(outage);
      await expect(
        client.readParRedemptionRequest(CTX, { ...reference, requestAddress })
      ).rejects.toMatchObject(outage);
      await expect(
        client.buildParRedemptionCancel(CTX, { ...reference, owner: OWNER, requestAddress })
      ).rejects.toMatchObject(outage);
      await expect(client.buildParRedemptionRequest(CTX, sharesParRequest)).rejects.toMatchObject(
        outage
      );
    }
  });

  it("fails each request with the code its reads had, cold and warm", async () => {
    const withRequest = withPrime(fixtureState());
    const requestAddress = withOpenRequest(withRequest);
    const free = withPrime(fixtureState());
    const failure = (code: string, read = "Hastra accounts") => ({
      code,
      message: `The Solana RPC answered HTTP 429 while reading ${read}.`,
    });
    const client = makeClient();
    const cases: [
      string,
      ReturnType<typeof fixtureState>,
      () => Promise<unknown>,
      ReturnType<typeof failure>,
    ][] = [
      [
        withRequest.stakeVault,
        withRequest,
        () => client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [] }),
        failure("PROGRAM_MISMATCH"),
      ],
      [
        ata(OWNER, DEPLOYMENT.primeMint),
        withRequest,
        () => client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [] }),
        failure("POSITION_UNREADABLE"),
      ],
      [
        withRequest.stakeVault,
        withRequest,
        () => client.readParRedemptionRequest(CTX, { ...reference, requestAddress }),
        failure("PROGRAM_MISMATCH"),
      ],
      [
        requestAddress,
        withRequest,
        () => client.readParRedemptionRequest(CTX, { ...reference, requestAddress }),
        failure("REQUEST_UNREADABLE", `account ${requestAddress}`),
      ],
      [
        withRequest.stakeVault,
        withRequest,
        () => client.buildParRedemptionCancel(CTX, { ...reference, owner: OWNER, requestAddress }),
        failure("PROGRAM_MISMATCH"),
      ],
      [
        requestAddress,
        withRequest,
        () => client.buildParRedemptionCancel(CTX, { ...reference, owner: OWNER, requestAddress }),
        failure("REQUEST_UNREADABLE"),
      ],
      [
        ata(OWNER, DEPLOYMENT.wYldsMint),
        withRequest,
        () => client.buildParRedemptionCancel(CTX, { ...reference, owner: OWNER, requestAddress }),
        failure("REQUEST_UNREADABLE"),
      ],
      [
        free.stakeVault,
        free,
        () => client.buildParRedemptionRequest(CTX, sharesParRequest),
        failure("PROGRAM_MISMATCH"),
      ],
      [
        REQUEST_PDA,
        free,
        () => client.buildParRedemptionRequest(CTX, sharesParRequest),
        failure("REQUEST_UNREADABLE", `account ${REQUEST_PDA}`),
      ],
      [
        ata(OWNER, DEPLOYMENT.wYldsMint),
        free,
        () => client.buildParRedemptionRequest(CTX, sharesParRequest),
        failure("PROGRAM_MISMATCH"),
      ],
      [TICKET, free, () => client.buildVaultWithdrawal(CTX, dexExit), failure("PROGRAM_MISMATCH")],
      [
        ata(OWNER, USDC),
        free,
        () => client.buildVaultDeposit(CTX, { ...reference, owner: OWNER, amount: "100" }),
        failure("PROGRAM_MISMATCH"),
      ],
    ];
    for (const remembered of [false, true]) {
      for (const [address, fixture, run, expected] of cases) {
        resetHastraReadCaches();
        stubRpc(fixture.accounts);
        if (remembered) await client.getParRedemptionOptions(CTX, reference);
        failReadsOf(address);
        await expect(run()).rejects.toMatchObject(expected);
      }
    }
  });

  it("keeps a rent minimum ten minutes per endpoint and never keeps a failure", async () => {
    const fixture = withPrime(fixtureState());
    const rentRequests = () =>
      rpcCalls().filter((call) => call.method === "getMinimumBalanceForRentExemption").length;
    stubRpc(fixture.accounts);
    rateLimit((method) => method === "getMinimumBalanceForRentExemption");
    await expect(makeClient().buildVaultWithdrawal(CTX, dexExit)).rejects.toMatchObject({
      code: "PROGRAM_MISMATCH",
      message: "The Solana RPC answered HTTP 429 while reading classic token-account rent.",
    });

    stubRpc(fixture.accounts);
    await makeClient().buildVaultWithdrawal(CTX, dexExit);
    await makeClient().buildVaultWithdrawal(CTX, dexExit);
    expect(rentRequests()).toBe(1);

    stubRpc(fixture.accounts);
    await makeClient({}, "https://other-rpc.test").buildVaultWithdrawal(CTX, dexExit);
    expect(rentRequests()).toBe(1);

    stubRpc(fixture.accounts);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    await makeClient().buildVaultWithdrawal(CTX, dexExit);
    expect(rentRequests()).toBe(1);
  });

  it("surfaces a rent failure only where the build uses the rent", async () => {
    stubRpc(withPrime(fixtureState({ stakePaused: true })).accounts);
    rateLimit((method) => method === "getMinimumBalanceForRentExemption");
    await expect(makeClient().buildVaultWithdrawal(CTX, dexExit)).rejects.toMatchObject({
      code: "WITHDRAW_REFUSED",
    });

    stubRpc(withPrime(fixtureState()).accounts);
    rateLimit((method) => method === "getMinimumBalanceForRentExemption");
    await expect(makeClient().buildVaultWithdrawal(CTX, dexExit)).rejects.toMatchObject({
      code: "PROGRAM_MISMATCH",
      message: "The Solana RPC answered HTTP 429 while reading classic token-account rent.",
    });

    stubRpc(withPrime(fixtureState()).accounts);
    rateLimit((method, n) => method === "getMinimumBalanceForRentExemption" && n === 1);
    await expect(
      makeClient().buildParRedemptionRequest(CTX, sharesParRequest)
    ).rejects.toMatchObject({
      code: "PROGRAM_MISMATCH",
      message: "The Solana RPC answered HTTP 429 while reading redemption-request rent.",
    });

    // Once known, a rent outage no longer reaches the build.
    stubRpc(withPrime(fixtureState()).accounts);
    await makeClient().buildParRedemptionRequest(CTX, sharesParRequest);
    rateLimit((method) => method === "getMinimumBalanceForRentExemption");
    await expect(makeClient().buildVaultWithdrawal(CTX, dexExit)).resolves.toMatchObject({
      cluster: "mainnet-beta",
    });
    await expect(
      makeClient().buildParRedemptionRequest(CTX, sharesParRequest)
    ).resolves.toMatchObject({ requestAddress: REQUEST_PDA });
  });
});

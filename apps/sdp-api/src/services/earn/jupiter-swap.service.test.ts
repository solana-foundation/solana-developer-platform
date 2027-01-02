import { OndoVaultDirectClient } from "@sdp/ondo/client";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import { ONDO_DEPLOYMENTS } from "@sdp/types/ondo-programs";
import { SOL_MINT, SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "@/runtime/logger";
import { env } from "@/test/helpers/env";
import { fetchFailedError } from "@/test/helpers/rpc-errors";
import type { Env } from "@/types/env";
import {
  addSwapLegToVaultPlan,
  COMPACT_SWAP_ROUTE,
  computeUnitLimitInstruction,
  fetchJupiterSwapLeg,
  fetchJupiterSwapQuote,
  JupiterIntermediateAtaRequiredError,
  type JupiterSwapRequest,
  requireEarnSwapMintMetadata,
  withComputeUnitLimit,
} from "./jupiter-swap.service";
import { createJupiterSwapPort } from "./jupiter-swap-port";
import { createVaultDeadline, VaultDeadlineExceededError } from "./vault-deadline";

/**
 * The Jupiter swap leg: request shape, credential fail-close, wire → plan
 * conversion (instruction order, numeric account roles, lookup-table keys),
 * amount scaling through real mint decimals, and readable refusals for every
 * upstream failure class. `fetch` is stubbed — no network.
 */

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
const WYLDS = HASTRA_DEPLOYMENTS["mainnet-beta"]?.wYldsMint;
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const PAYER = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const JUPITER_EVENT_AUTHORITY = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
const AMM_KEY = "8gNiGmM7YtGz2CjNw1Cuja9BSTdBXDgFM9G5jTxeMLDF";
const ROUTE_V2_DISCRIMINATOR = "bb64facc31c4af14";
const SHARED_ACCOUNTS_ROUTE_V2_DISCRIMINATOR = "d19853937cfed8e9";
const UNSUPPORTED_ROUTE_DISCRIMINATOR = "0000000000000000";
let SOURCE_TOKEN_ACCOUNT: string;
let DESTINATION_TOKEN_ACCOUNT: string;

const fetchMock = vi.fn();

function swapEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    JUPITER_SWAP_API_URL: "https://jupiter.mock.invalid/swap/v2",
    JUPITER_SWAP_API_KEY: "jup_test_key",
    ...overrides,
  } as Env;
}

function request(overrides: Partial<JupiterSwapRequest> = {}): JupiterSwapRequest {
  return {
    inputMint: USDC,
    outputMint: PYUSD,
    amount: "25",
    owner: OWNER,
    slippageBps: 50,
    ...overrides,
  };
}

function routeData(
  overrides: {
    discriminator?: string;
    inAmount?: bigint;
    quotedOutAmount?: bigint;
    slippageBps?: number;
    platformFeeBps?: number;
    positiveSlippageBps?: number;
    opaqueRoutePlan?: number[];
  } = {}
): string {
  const data = Buffer.alloc(8 + 1 + 8 + 8 + 2 + 2 + 2);
  Buffer.from(overrides.discriminator ?? SHARED_ACCOUNTS_ROUTE_V2_DISCRIMINATOR, "hex").copy(
    data,
    0
  );
  data.writeUInt8(0, 8); // shared route id
  data.writeBigUInt64LE(overrides.inAmount ?? 25_000_000n, 9);
  data.writeBigUInt64LE(overrides.quotedOutAmount ?? 24_990_000n, 17);
  data.writeUInt16LE(overrides.slippageBps ?? 50, 25);
  data.writeUInt16LE(overrides.platformFeeBps ?? 0, 27);
  data.writeUInt16LE(overrides.positiveSlippageBps ?? 0, 29);
  return Buffer.concat([data, Buffer.from(overrides.opaqueRoutePlan ?? [0, 0, 0, 0])]).toString(
    "base64"
  );
}

function directRouteData(): string {
  const data = Buffer.alloc(8 + 8 + 8 + 2 + 2 + 2 + 4);
  Buffer.from(ROUTE_V2_DISCRIMINATOR, "hex").copy(data, 0);
  data.writeBigUInt64LE(25_000_000n, 8);
  data.writeBigUInt64LE(24_990_000n, 16);
  data.writeUInt16LE(50, 24);
  data.writeUInt16LE(0, 26);
  data.writeUInt16LE(0, 28);
  return data.toString("base64");
}

function sharedRouteAccounts(
  overrides: Partial<
    Record<number, { pubkey: string; isSigner: boolean; isWritable: boolean }>
  > = {}
) {
  const accounts = [
    { pubkey: JUPITER_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: OWNER, isSigner: true, isWritable: false },
    { pubkey: SOURCE_TOKEN_ACCOUNT, isSigner: false, isWritable: true },
    { pubkey: USDC, isSigner: false, isWritable: true },
    { pubkey: PYUSD, isSigner: false, isWritable: true },
    { pubkey: DESTINATION_TOKEN_ACCOUNT, isSigner: false, isWritable: true },
    { pubkey: USDC, isSigner: false, isWritable: false },
    { pubkey: PYUSD, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAMS["spl-token"], isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAMS["token-2022"], isSigner: false, isWritable: false },
    { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
    { pubkey: JUPITER_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: AMM_KEY, isSigner: false, isWritable: true },
  ];
  for (const [index, account] of Object.entries(overrides)) {
    if (account) accounts[Number(index)] = account;
  }
  return accounts;
}

function directRouteAccounts() {
  return [
    { pubkey: OWNER, isSigner: true, isWritable: false },
    { pubkey: SOURCE_TOKEN_ACCOUNT, isSigner: false, isWritable: true },
    { pubkey: DESTINATION_TOKEN_ACCOUNT, isSigner: false, isWritable: true },
    { pubkey: USDC, isSigner: false, isWritable: false },
    { pubkey: PYUSD, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAMS["spl-token"], isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAMS["token-2022"], isSigner: false, isWritable: false },
    { pubkey: JUPITER_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
    { pubkey: JUPITER_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: AMM_KEY, isSigner: false, isWritable: true },
  ];
}

function swapInstruction(
  overrides: {
    programId?: string;
    data?: string;
    accounts?: ReturnType<typeof sharedRouteAccounts>;
  } = {}
) {
  return {
    programId: overrides.programId ?? JUPITER_PROGRAM,
    accounts: overrides.accounts ?? sharedRouteAccounts(),
    data: overrides.data ?? routeData(),
  };
}

function ataCreateInstruction(
  mint: string,
  tokenAccount: string,
  tokenProgram: string,
  payer = OWNER
) {
  return {
    programId: ATA_PROGRAM,
    accounts: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: tokenAccount, isSigner: false, isWritable: true },
      { pubkey: OWNER, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: "AQ==",
  };
}

function buildResponse(overrides: Record<string, unknown> = {}) {
  return {
    inputMint: USDC,
    outputMint: PYUSD,
    inAmount: "25000000",
    outAmount: "24990000",
    otherAmountThreshold: "24865050",
    slippageBps: 50,
    priceImpactPct: "0.0001",
    routePlan: [{ swapInfo: { label: "Whirlpool" } }],
    computeBudgetInstructions: [],
    setupInstructions: [
      ataCreateInstruction(PYUSD, DESTINATION_TOKEN_ACCOUNT, SPL_TOKEN_PROGRAMS["token-2022"]),
    ],
    swapInstruction: swapInstruction(),
    cleanupInstruction: null,
    otherInstructions: [],
    tipInstruction: null,
    addressesByLookupTableAddress: {
      D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6: [OWNER],
    },
    ...overrides,
  };
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

beforeAll(async () => {
  [[SOURCE_TOKEN_ACCOUNT], [DESTINATION_TOKEN_ACCOUNT]] = await Promise.all([
    findAssociatedTokenPda({
      owner: address(OWNER),
      mint: address(USDC),
      tokenProgram: address(SPL_TOKEN_PROGRAMS["spl-token"]),
    }),
    findAssociatedTokenPda({
      owner: address(OWNER),
      mint: address(PYUSD),
      tokenProgram: address(SPL_TOKEN_PROGRAMS["token-2022"]),
    }),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchJupiterSwapLeg", () => {
  it("admits Hastra's pinned wYLDS intermediate without adding it to global token surfaces", () => {
    expect(WYLDS).toBeDefined();
    expect(requireEarnSwapMintMetadata(WYLDS ?? "", "funding token")).toEqual({
      decimals: 6,
      tokenProgram: "spl-token",
    });
    expect(WELL_KNOWN_TOKENS).not.toHaveProperty("WYLDS");
  });

  it("fails closed when no API key is deployed, naming the variable only in the log", async () => {
    const logged = vi.spyOn(getLogger(), "warn");
    await expect(
      fetchJupiterSwapLeg(
        swapEnv({ JUPITER_SWAP_API_KEY: undefined }),
        createVaultDeadline(),
        request()
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: "Swaps aren't available in this environment.",
    });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("JUPITER_SWAP_API_KEY"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks /build for an ExactIn swap in source-token atoms, keyed and SOL-wrap-free", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse()));

    await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://jupiter.mock.invalid/swap/v2/build");
    expect(parsed.searchParams.get("inputMint")).toBe(USDC);
    expect(parsed.searchParams.get("outputMint")).toBe(PYUSD);
    // "25" at USDC's 6 decimals — scaled through the pinned catalogue, never a float.
    expect(parsed.searchParams.get("amount")).toBe("25000000");
    expect(parsed.searchParams.get("taker")).toBe(OWNER);
    expect(parsed.searchParams.get("payer")).toBeNull();
    expect(parsed.searchParams.has("dexes")).toBe(false);
    expect(parsed.searchParams.get("slippageBps")).toBe("50");
    expect(parsed.searchParams.get("wrapAndUnwrapSol")).toBe("false");
    expect(parsed.searchParams.get("maxAccounts")).toBe("40");
    expect(parsed.searchParams.has("maxBytes")).toBe(false);
    expect(parsed.searchParams.get("instructionVersion")).toBe("V2");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("jup_test_key");
  });

  it("forwards account and wire-size budgets on the compact-route retry", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse()));

    await fetchJupiterSwapLeg(
      swapEnv(),
      createVaultDeadline(),
      request({ maxAccounts: 24, maxBytes: 700 })
    );

    const [url] = fetchMock.mock.calls[0] as [string];
    const { searchParams } = new URL(url);
    expect(searchParams.get("maxAccounts")).toBe("24");
    expect(searchParams.get("maxBytes")).toBe("700");
  });

  const sponsoredDexes = "Raydium CLMM,Perena,Whirlpool";
  it.each([
    { mode: "partner", options: {}, dexes: null },
    { mode: "sponsored", options: { sponsored: true }, dexes: sponsoredDexes },
    {
      mode: "compact sponsored",
      options: { sponsored: true, ...COMPACT_SWAP_ROUTE },
      dexes: sponsoredDexes,
    },
  ])("pins the payer and venue policy for a $mode build", async ({ options, dexes }) => {
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          setupInstructions: [
            ataCreateInstruction(
              PYUSD,
              DESTINATION_TOKEN_ACCOUNT,
              SPL_TOKEN_PROGRAMS["token-2022"],
              PAYER
            ),
          ],
        })
      )
    );

    const leg = await fetchJupiterSwapLeg(
      swapEnv(),
      createVaultDeadline(),
      request({ payer: PAYER, ...options })
    );

    const [url] = fetchMock.mock.calls[0] as [string];
    const { searchParams } = new URL(url);
    expect(searchParams.get("payer")).toBe(PAYER);
    expect(searchParams.get("dexes")).toBe(dexes);
    expect(leg.instructions[0]?.accounts[0]).toEqual({ address: PAYER, role: 3 });
    expect(leg.instructions[0]?.accounts[2]).toEqual({ address: OWNER, role: 0 });
    expect(leg.instructions[1]?.accounts[1]).toEqual({ address: OWNER, role: 2 });
  });

  it.each([undefined, OWNER, "invalid"])(
    "refuses sponsored payer %s before asking Jupiter",
    async (payer) => {
      await expect(
        fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request({ sponsored: true, payer }))
      ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  async function expectInvalidSponsoredBuild(overrides: Record<string, unknown>) {
    fetchMock.mockResolvedValue(okResponse(buildResponse(overrides)));
    await expect(
      fetchJupiterSwapLeg(
        swapEnv(),
        createVaultDeadline(),
        request({ sponsored: true, payer: PAYER })
      )
    ).rejects.toMatchObject({ statusCode: 503, code: "PROVIDER_UNAVAILABLE" });
  }

  it("refuses an owner-funded ATA on a sponsored build", async () => {
    await expectInvalidSponsoredBuild({});
  });

  it.each([{ accounts: null }, { accounts: [null] }])(
    "refuses malformed sponsored swap accounts (%o)",
    async ({ accounts }) => {
      await expectInvalidSponsoredBuild({
        setupInstructions: [],
        swapInstruction: { ...swapInstruction(), accounts },
      });
    }
  );

  it.each([
    { isSigner: 0, isWritable: true },
    { isSigner: false, isWritable: "false" },
    { isSigner: false },
  ])("rejects malformed account flags in the route tail (%o)", async (flags) => {
    const accounts = [...sharedRouteAccounts().slice(0, -1), { pubkey: AMM_KEY, ...flags }];
    await expectInvalidSponsoredBuild({
      setupInstructions: [],
      swapInstruction: { ...swapInstruction(), accounts },
    });
  });

  it.each([null, { pubkey: PAYER, isSigner: true, isWritable: 1 }])(
    "rejects a malformed sponsored setup account (%o)",
    async (payer) => {
      const setup = ataCreateInstruction(
        PYUSD,
        DESTINATION_TOKEN_ACCOUNT,
        SPL_TOKEN_PROGRAMS["token-2022"],
        PAYER
      );
      const accounts = [payer, ...setup.accounts.slice(1)];
      await expectInvalidSponsoredBuild({ setupInstructions: [{ ...setup, accounts }] });
    }
  );

  it("normalizes the answer: ordered instructions, numeric roles, tables, scaled amounts", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse()));

    const leg = await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());

    // Exact idempotent ATA setup → validated Jupiter ExactIn route. Compute
    // price, cleanup, tip, and other response-controlled work is never admitted.
    expect(leg.instructions.map((instruction) => instruction.data)).toEqual(["AQ==", routeData()]);
    // Numeric AccountRole wire format: bit 0 writable, bit 1 signer.
    expect(leg.instructions[1]?.accounts[1]).toEqual({ address: OWNER, role: 2 });
    expect(leg.instructions[1]?.accounts[2]).toEqual({ address: SOURCE_TOKEN_ACCOUNT, role: 1 });
    expect(leg.lookupTableAddresses).toEqual(["D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6"]);
    expect(leg.quotedAmount).toBe("24.99");
    // otherAmountThreshold at PYUSD's 6 decimals — the deposit-sizing floor.
    expect(leg.minOutAmount).toBe("24.86505");
    expect(leg.priceImpactPct).toBe("0.0001");
    expect(leg.routeLabels).toEqual(["Whirlpool"]);
  });

  it("refuses a funding or deposit mint outside the pinned catalogue", async () => {
    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request({ inputMint: OWNER }))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request({ outputMint: OWNER }))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["0", "0.0000001", "18446744073709.551616"])(
    "refuses swap amount %s before asking Jupiter",
    async (amount) => {
      await expect(
        fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request({ amount }))
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "BAD_REQUEST",
        details: { reason: "invalid_swap_amount" },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("distinguishes an exact intermediate ATA create from a malformed setup", async () => {
    const tokenProgram = SPL_TOKEN_PROGRAMS["spl-token"];
    const [intermediateAta] = await findAssociatedTokenPda({
      owner: address(OWNER),
      mint: address(SOL_MINT),
      tokenProgram: address(tokenProgram),
    });
    fetchMock
      .mockResolvedValueOnce(
        okResponse(
          buildResponse({
            setupInstructions: [ataCreateInstruction(SOL_MINT, intermediateAta, tokenProgram)],
          })
        )
      )
      .mockResolvedValueOnce(
        okResponse(
          buildResponse({
            setupInstructions: [ataCreateInstruction(SOL_MINT, SOURCE_TOKEN_ACCOUNT, tokenProgram)],
          })
        )
      );

    const rejectedRoute = fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());
    await expect(rejectedRoute).rejects.toBeInstanceOf(JupiterIntermediateAtaRequiredError);
    await expect(rejectedRoute).rejects.toMatchObject({
      message: "This swap route requires an intermediate token account",
      details: { reason: "swap_requires_intermediate_account" },
    });
    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ statusCode: 503, code: "PROVIDER_UNAVAILABLE" });
  });

  it("refuses a setup instruction outside the exact owner ATA contract", async () => {
    const FOREIGN_PROGRAM = "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx";
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          setupInstructions: [{ programId: FOREIGN_PROGRAM, accounts: [], data: "AQ==" }],
        })
      )
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("refuses a swap instruction that does not run Jupiter's aggregator, even an allowlisted program", async () => {
    // A "swap" that is really a bare token instruction is a substituted
    // operation, not a route, regardless of whether the program is otherwise
    // a legitimate part of Solana token handling.
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          swapInstruction: {
            programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            accounts: sharedRouteAccounts(),
            data: routeData(),
          },
        })
      )
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("refuses an instruction that requires a signer other than the owner or requested payer", async () => {
    const FOREIGN_SIGNER = "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx";
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          swapInstruction: swapInstruction({
            accounts: sharedRouteAccounts({
              0: { pubkey: FOREIGN_SIGNER, isSigner: true, isWritable: false },
            }),
          }),
        })
      )
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it.each([
    { sponsored: false, isSigner: true, isWritable: false },
    { sponsored: false, isSigner: false, isWritable: false },
    { sponsored: true, isSigner: false, isWritable: false },
    { sponsored: true, isSigner: false, isWritable: true },
  ])(
    "refuses a distinct payer anywhere in the swap route (%o)",
    async ({ sponsored, isSigner, isWritable }) => {
      const accounts = sharedRouteAccounts();
      accounts.push({ pubkey: PAYER, isSigner, isWritable });
      fetchMock.mockResolvedValue(
        okResponse(
          buildResponse({
            setupInstructions: [],
            swapInstruction: swapInstruction({ accounts }),
          })
        )
      );

      await expect(
        fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request({ payer: PAYER, sponsored }))
      ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    }
  );

  it.each(["setupInstructions", "cleanupInstruction", "otherInstructions"] as const)(
    "refuses a taker-authorized token transfer smuggled into %s",
    async (field) => {
      const transfer = {
        programId: SPL_TOKEN_PROGRAMS["spl-token"],
        accounts: [
          { pubkey: SOURCE_TOKEN_ACCOUNT, isSigner: false, isWritable: true },
          { pubkey: USDC, isSigner: false, isWritable: true },
          { pubkey: OWNER, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]).toString("base64"),
      };
      const override =
        field === "cleanupInstruction" ? { [field]: transfer } : { [field]: [transfer] };
      fetchMock.mockResolvedValue(okResponse(buildResponse(override)));

      await expect(
        fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
      ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    }
  );

  it("refuses an ATA create whose owner, mint, address, token program, or opcode is not exact", async () => {
    const malformed = ataCreateInstruction(
      PYUSD,
      DESTINATION_TOKEN_ACCOUNT,
      SPL_TOKEN_PROGRAMS["token-2022"]
    );
    malformed.accounts[2] = { pubkey: USDC, isSigner: false, isWritable: false };
    fetchMock.mockResolvedValue(okResponse(buildResponse({ setupInstructions: [malformed] })));

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it.each([
    ["inputMint", OWNER],
    ["outputMint", OWNER],
    ["inAmount", "24999999"],
    ["slippageBps", 51],
  ] as const)("refuses a quote with mismatched %s", async (field, value) => {
    fetchMock.mockResolvedValue(okResponse(buildResponse({ [field]: value })));

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("refuses a route that sends output anywhere but the owner's pinned ATA", async () => {
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          swapInstruction: swapInstruction({
            accounts: sharedRouteAccounts({
              5: { pubkey: USDC, isSigner: false, isWritable: true },
            }),
          }),
        })
      )
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it.each([
    ["amount", routeData({ inAmount: 24_999_999n })],
    ["quoted output", routeData({ quotedOutAmount: 24_989_999n })],
    ["slippage", routeData({ slippageBps: 51 })],
    ["platform fee", routeData({ platformFeeBps: 1 })],
    ["positive slippage", routeData({ positiveSlippageBps: 1 })],
    ["instruction variant", routeData({ discriminator: UNSUPPORTED_ROUTE_DISCRIMINATOR })],
  ] as const)("refuses a swap instruction with mismatched %s semantics", async (_field, data) => {
    fetchMock.mockResolvedValue(
      okResponse(buildResponse({ swapInstruction: swapInstruction({ data }) }))
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("refuses a reported floor above the exact ceil-rounded floor encoded on chain", async () => {
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          outAmount: "24990001",
          // Jupiter derives ceil(24_990_001 * 9_950 / 10_000) = 24_865_051.
          // Claiming one atom more must not satisfy a caller's minimum-output intent.
          otherAmountThreshold: "24865052",
          swapInstruction: swapInstruction({
            data: routeData({ quotedOutAmount: 24_990_001n }),
          }),
        })
      )
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("keeps Jupiter route internals opaque behind the pinned aggregator boundary", async () => {
    const accounts = sharedRouteAccounts();
    accounts.push({ pubkey: AMM_KEY, isSigner: false, isWritable: true });
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          routePlan: [{ swapInfo: { label: "AlphaQ" } }, { swapInfo: { label: "Whirlpool" } }],
          swapInstruction: swapInstruction({
            accounts,
            // The route bytes and remaining venue accounts belong to the
            // allowlisted Jupiter program. SDP validates the stable outer
            // economic envelope without coupling to Jupiter's private enum.
            data: routeData({ opaqueRoutePlan: [2, 0, 0, 0, 101, 17, 16, 39] }),
          }),
        })
      )
    );

    const leg = await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());

    expect(leg.routeLabels).toEqual(["AlphaQ", "Whirlpool"]);
    expect(leg.instructions[1]?.accounts.at(-1)).toEqual({ address: AMM_KEY, role: 1 });
  });

  it("accepts Jupiter's non-shared ExactIn V2 route with the same fixed semantics", async () => {
    fetchMock.mockResolvedValue(
      okResponse(
        buildResponse({
          setupInstructions: [],
          swapInstruction: swapInstruction({
            accounts: directRouteAccounts(),
            data: directRouteData(),
          }),
        })
      )
    );

    const leg = await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());

    expect(leg.instructions).toHaveLength(1);
    expect(leg.instructions[0]?.accounts[0]).toEqual({ address: OWNER, role: 2 });
    expect(leg.instructions[0]?.accounts[2]).toEqual({
      address: DESTINATION_TOKEN_ACCOUNT,
      role: 1,
    });
  });

  it("surfaces Jupiter's route refusal with swap guidance", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "No route found for this pair" }), { status: 422 })
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "BAD_REQUEST",
      message:
        "Jupiter could not route this swap: No route found for this pair. Try a different amount.",
      details: { reason: "swap_route_unavailable" },
    });
  });

  it("answers a Jupiter 401 as an upstream failure", async () => {
    const status = 401;
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "Private upstream detail" }), { status })
    );

    const result = fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());
    await expect(result).rejects.toMatchObject({
      statusCode: 503,
      code: "PROVIDER_UNAVAILABLE",
      details: { status },
    });
    await expect(result).rejects.not.toThrow("Private upstream detail");
  });

  it.each([
    { name: "a dropped connection", cause: fetchFailedError("ECONNRESET") },
    { name: "a timeout", cause: new DOMException("The operation timed out.", "TimeoutError") },
  ])("answers $name while building as an outage", async ({ cause }) => {
    fetchMock.mockRejectedValue(cause);

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "PROVIDER_UNAVAILABLE",
      message: "The swap service is temporarily unavailable. Try again shortly.",
      cause,
    });
  });

  it("answers a build that outlives the deadline as an outage", async () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(25), request())
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "PROVIDER_UNAVAILABLE",
      cause: expect.any(VaultDeadlineExceededError),
    });
  });

  it("refuses malformed amounts rather than scaling garbage", async () => {
    fetchMock.mockResolvedValue(
      okResponse(buildResponse({ otherAmountThreshold: "not-a-number" }))
    );

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "PROVIDER_UNAVAILABLE",
      message: expect.stringContaining("malformed amounts"),
    });
  });

  it("refuses a zero post-slippage output instead of building a zero deposit", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse({ otherAmountThreshold: "0" })));

    await expect(
      fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request())
    ).rejects.toThrowError(/zero after slippage/);
  });
});

describe("addSwapLegToVaultPlan", () => {
  it("prepends the swap instructions and unions lookup tables, keeping provider testimony", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse()));
    const leg = await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());

    const providerInstruction = {
      programAddress: JUPITER_PROGRAM,
      accounts: [],
      data: "ZGVwb3NpdA==",
    };
    const plan = {
      cluster: "mainnet-beta" as const,
      instructions: [providerInstruction],
      lookupTables: [
        "D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6",
        "8gNiGmM7YtGz2CjNw1Cuja9BSTdBXDgFM9G5jTxeMLDF",
      ],
      assetIdentity: { depositTokenMint: PYUSD, shareMint: USDC },
      accepted: { amount: "24.86505" },
      createsShareAccount: true,
    };

    const composed = addSwapLegToVaultPlan(plan, leg, "before");

    expect(composed.instructions.map((instruction) => instruction.data)).toEqual([
      "AQ==",
      routeData(),
      "ZGVwb3NpdA==",
    ]);
    expect(composed.lookupTables).toEqual([
      "D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6",
      "8gNiGmM7YtGz2CjNw1Cuja9BSTdBXDgFM9G5jTxeMLDF",
    ]);
    expect(composed.assetIdentity).toEqual(plan.assetIdentity);
    expect(composed.accepted).toEqual(plan.accepted);
    expect(composed.createsShareAccount).toBe(true);
    // The input plan is not mutated.
    expect(plan.instructions).toHaveLength(1);
  });

  it("appends the swap after an exit", async () => {
    fetchMock.mockResolvedValue(okResponse(buildResponse()));
    const leg = await fetchJupiterSwapLeg(swapEnv(), createVaultDeadline(), request());
    const plan = {
      cluster: "mainnet-beta" as const,
      instructions: [{ programAddress: JUPITER_PROGRAM, accounts: [], data: "ZXhpdA==" }],
      lookupTables: ["8gNiGmM7YtGz2CjNw1Cuja9BSTdBXDgFM9G5jTxeMLDF"],
      assetIdentity: { depositTokenMint: PYUSD, shareMint: USDC },
      accepted: { amount: "24.86505" },
      createsShareAccount: false,
    };

    const composed = addSwapLegToVaultPlan(plan, leg, "after");

    expect(composed.instructions.map((instruction) => instruction.data)).toEqual([
      "ZXhpdA==",
      "AQ==",
      routeData(),
    ]);
    expect(composed.lookupTables[0]).toBe("8gNiGmM7YtGz2CjNw1Cuja9BSTdBXDgFM9G5jTxeMLDF");
  });
});

describe("fetchJupiterSwapQuote", () => {
  function quoteResponse(overrides: Record<string, unknown> = {}) {
    return {
      inputMint: USDC,
      outputMint: PYUSD,
      inAmount: "25000000",
      outAmount: "24990000",
      priceImpactPct: "0.0001",
      router: "metis",
      ...overrides,
    };
  }

  it("prices through /order with no taker and maps atoms to decimal strings", async () => {
    fetchMock.mockResolvedValue(okResponse(quoteResponse()));

    const quote = await fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
      inputMint: USDC,
      outputMint: PYUSD,
      amount: "25.0000000",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/order?");
    expect(url).toContain("amount=25000000");
    expect(url).not.toContain("taker=");
    expect(new URL(url).searchParams.get("excludeRouters")).toBe("jupiterz,dflow,okx");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("jup_test_key");
    expect(quote).toEqual({ outAmount: "24.99", priceImpactPct: "0.0001" });
  });

  it("fails closed without the platform credential", async () => {
    await expect(
      fetchJupiterSwapQuote(swapEnv({ JUPITER_SWAP_API_KEY: undefined }), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers a swap Jupiter won't route as a refusal, in one fixed sentence", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "No route found for this pair" }), { status: 400 })
    );
    await expect(
      fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({
      code: "SWAP_REFUSED",
      message: "Jupiter can't route this swap right now.",
    });
  });

  it("answers a timeout or a dropped connection as unavailable", async () => {
    fetchMock.mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"));
    await expect(
      fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
  });

  it.each([401, 403, 404, 408, 429, 502])(
    "answers an upstream %i as unavailable, never a refusal",
    async (status) => {
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "nope" }), { status }));
      await expect(
        fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
          inputMint: USDC,
          outputMint: PYUSD,
          amount: "25",
        })
      ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
    }
  );

  it("refuses a quote outside the requested contract", async () => {
    fetchMock.mockResolvedValue(okResponse(quoteResponse({ inAmount: "1" })));
    await expect(
      fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it.each(["jupiterz", "dflow", "okx", undefined])(
    "refuses a %s quote the instruction builder cannot execute",
    async (router) => {
      fetchMock.mockResolvedValue(okResponse(quoteResponse({ router })));
      await expect(
        fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
          inputMint: USDC,
          outputMint: PYUSD,
          amount: "25",
        })
      ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    }
  );

  it.each([null, 24990000, "0", "18446744073709551616"])(
    "answers invalid output %s as unavailable instead of publishing an inaccurate valuation",
    async (outAmount) => {
      fetchMock.mockResolvedValue(okResponse(quoteResponse({ outAmount })));
      await expect(
        fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
          inputMint: USDC,
          outputMint: PYUSD,
          amount: "25",
        })
      ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
    }
  );

  it("rejects a malformed price impact before exposing the quote to a provider", async () => {
    fetchMock.mockResolvedValue(okResponse(quoteResponse({ priceImpactPct: { value: "0" } })));
    await expect(
      fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
  });

  it("answers malformed amounts from upstream as unavailable", async () => {
    fetchMock.mockResolvedValue(okResponse(quoteResponse({ outAmount: "not-a-number" })));
    await expect(
      fetchJupiterSwapQuote(swapEnv(), createVaultDeadline(), {
        inputMint: USDC,
        outputMint: PYUSD,
        amount: "25",
      })
    ).rejects.toMatchObject({ code: "SWAP_UNAVAILABLE" });
  });
});

describe("composed Ondo compute budget", () => {
  it("replaces the provider limit for probe and final simulation without changing economic instructions", () => {
    const limit = computeUnitLimitInstruction(800_000);
    const swap = { programAddress: JUPITER_PROGRAM, accounts: [], data: "AA==" };
    const price = { ...limit, data: Buffer.from([3, 0, 0, 0, 0, 0, 0, 0, 0]).toString("base64") };
    const plan = {
      cluster: "mainnet-beta" as const,
      instructions: [swap, limit, price, swap],
      lookupTables: [],
      assetIdentity: { depositTokenMint: USDC, shareMint: PYUSD },
      accepted: { amount: "25", minSharesOut: "24" },
    };
    const probe = withComputeUnitLimit(plan, 1_400_000);
    const final = withComputeUnitLimit(probe, 900_000);
    expect(probe.instructions).toEqual([computeUnitLimitInstruction(1_400_000), swap, price, swap]);
    expect(final.instructions).toEqual([computeUnitLimitInstruction(900_000), swap, price, swap]);
    expect(final.accepted).toEqual(plan.accepted);
    expect(plan.instructions).toEqual([swap, limit, price, swap]);
  });
});

describe("Ondo through the production swap port", () => {
  async function buildOndo(direction: "deposit" | "withdrawal", substituteDestination = false) {
    const usdy = ONDO_DEPLOYMENTS["mainnet-beta"]?.usdyMint;
    if (!usdy) throw new Error("Ondo deployment required");
    const inputMint = direction === "deposit" ? USDC : usdy;
    const outputMint = direction === "deposit" ? usdy : USDC;
    const tokenAccount = (mint: string) =>
      findAssociatedTokenPda({
        owner: address(OWNER),
        mint: address(mint),
        tokenProgram: address(SPL_TOKEN_PROGRAMS["spl-token"]),
      });
    const [[source], [destination]] = await Promise.all([
      tokenAccount(inputMint),
      tokenAccount(outputMint),
    ]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "https://rpc.mock.invalid") return okResponse({ result: { value: [] } });
      const parsed = new URL(url);
      const quote = {
        inputMint,
        outputMint,
        inAmount: "25000000",
        outAmount: "25000000",
        router: "metis",
      };
      if (parsed.pathname.endsWith("/order")) return okResponse(quote);
      expect(parsed.pathname).toBe("/swap/v2/build");
      expect(parsed.searchParams.get("inputMint")).toBe(inputMint);
      expect(parsed.searchParams.get("outputMint")).toBe(outputMint);
      const slippageBps = Number(parsed.searchParams.get("slippageBps"));
      const accounts = sharedRouteAccounts({
        2: { pubkey: source, isSigner: false, isWritable: true },
        5: {
          pubkey: substituteDestination ? AMM_KEY : destination,
          isSigner: false,
          isWritable: true,
        },
        6: { pubkey: inputMint, isSigner: false, isWritable: false },
        7: { pubkey: outputMint, isSigner: false, isWritable: false },
        9: { pubkey: SPL_TOKEN_PROGRAMS["spl-token"], isSigner: false, isWritable: false },
      });
      return okResponse(
        buildResponse({
          ...quote,
          slippageBps,
          otherAmountThreshold: "24500000",
          setupInstructions: [],
          swapInstruction: swapInstruction({
            accounts,
            data: routeData({ quotedOutAmount: 25_000_000n, slippageBps }),
          }),
        })
      );
    });
    const client = new OndoVaultDirectClient(
      async () => "https://rpc.mock.invalid",
      (_label, operation) => operation(() => {}),
      () => createJupiterSwapPort(swapEnv(), "Jupiter swaps")
    );
    const ctx = { env: {}, environment: "production" as const };
    const common = { owner: OWNER, providerReference: usdy };
    return direction === "deposit"
      ? client.buildVaultDeposit(ctx, { ...common, amount: "25", minSharesOut: "24.5" })
      : client.buildVaultWithdrawal(ctx, { ...common, shares: "25", minAmountOut: "24.5" });
  }

  it.each(["deposit", "withdrawal"] as const)(
    "binds a %s to the actual USDY mint, owner and floor",
    async (direction) => {
      const plan = await buildOndo(direction);
      expect(plan.assetIdentity).toEqual({
        depositTokenMint: USDC,
        shareMint: ONDO_DEPLOYMENTS["mainnet-beta"]?.usdyMint,
      });
      expect(plan.accepted).toEqual(
        direction === "deposit"
          ? { amount: "25", minSharesOut: "24.5" }
          : { shares: "25", minAmountOut: "24.5" }
      );
      expect(plan.instructions).toHaveLength(2);
    }
  );

  it.each(["deposit", "withdrawal"] as const)(
    "refuses a %s that redirects the output",
    async (direction) => {
      await expect(buildOndo(direction, true)).rejects.toMatchObject({
        code: "PROVIDER_UNAVAILABLE",
      });
    }
  );
});

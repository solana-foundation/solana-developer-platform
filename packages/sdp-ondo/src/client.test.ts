import { assertFireblocksProposal } from "@sdp/custody/testing/fireblocks-proposal";
import type { EarnRuntimeContext, EarnSwapLeg, EarnSwapPort } from "@sdp/earn/types";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import { formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { ONDO_DEPLOYMENTS } from "@sdp/types/ondo-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { getAddressDecoder } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ONDO_SWAP_COMPUTE_UNIT_LIMIT, OndoVaultDirectClient } from "./client";
import { SdpOndoError } from "./errors";

/**
 * Offline harness: the swap port is a stub and `globalThis.fetch` (the token
 * account read) is stubbed per test. Package tests touch no network — the
 * env-gated smoke test is the only exception, per the repo rule.
 */

const MAINNET = ONDO_DEPLOYMENTS["mainnet-beta"];
if (!MAINNET) throw new Error("test premise: mainnet deployment filled in");
const USDY = MAINNET.usdyMint;
const USDC = wellKnownMint("USDC", "mainnet-beta");
if (!USDC) throw new Error("test premise: mainnet USDC is a well-known mint");
const OWNER = "C4XGF8r1gQP7p2PeKcRAFNwGAU1gCxiinRufqddY1m98";
const USDY_ATA = "AM5oZfoUpUUpokKFVQgE23hmPAVw3dtEQatFHnMNP8DP";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const CTX: EarnRuntimeContext = { env: {}, environment: "production" };

function leg(minOutAmount: string, quotedAmount = minOutAmount): EarnSwapLeg {
  return {
    instructions: [
      {
        programAddress: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
        accounts: [{ address: OWNER, role: 3 }],
        data: "AA==",
      },
    ],
    lookupTableAddresses: ["9jQqxu5N6bV1qkh1Yv5F6zSMDNFCV2eqRV8HqvcHhk9V"],
    quotedAmount,
    minOutAmount,
    priceImpactPct: "0.0001",
    routeLabels: ["Whirlpool"],
  };
}

function makeClient(port: Partial<EarnSwapPort>, assertActive: () => void = () => {}) {
  const swapPort: EarnSwapPort = {
    quoteSwap: port.quoteSwap ?? (async () => ({ outAmount: "0", priceImpactPct: "0" })),
    buildSwapLeg: port.buildSwapLeg ?? (async () => leg("0")),
  };
  return new OndoVaultDirectClient(
    async () => "https://rpc.test",
    (_label, operation) => operation(assertActive),
    () => swapPort
  );
}

function tokenAccount(amount: string, pubkey = USDY_ATA, state = "initialized", owner = OWNER) {
  return {
    pubkey,
    account: {
      owner: TOKEN_PROGRAM,
      data: {
        parsed: {
          type: "account",
          info: { mint: USDY, owner, state, tokenAmount: { amount, decimals: 6 } },
        },
      },
    },
  };
}

function stubAccounts(value: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { value } }))
  );
}

function stubTokenAccounts(amounts: string[]) {
  stubAccounts(amounts.map((amount, index) => tokenAccount(amount, index === 0 ? USDY_ATA : USDC)));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("buildVaultDeposit", () => {
  it("refuses a deposit without a slippage floor", async () => {
    const client = makeClient({});
    await expect(
      client.buildVaultDeposit(CTX, { providerReference: USDY, owner: OWNER, amount: "100" })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it("refuses a foreign rent payer", async () => {
    const client = makeClient({});
    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: USDY,
        owner: OWNER,
        amount: "100",
        minSharesOut: "87",
        rentPayer: USDC,
      })
    ).rejects.toMatchObject({ code: "DEPOSIT_REFUSED" });
  });

  it("refuses a reference that is not the USDY instrument", async () => {
    const client = makeClient({});
    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: USDC,
        owner: OWNER,
        amount: "100",
        minSharesOut: "87",
      })
    ).rejects.toMatchObject({ code: "UNSUPPORTED_VAULT" });
  });

  it("refuses sub-atom precision instead of rounding", async () => {
    const client = makeClient({});
    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: USDY,
        owner: OWNER,
        amount: "100.1234567",
        minSharesOut: "87",
      })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it("refuses when the market pays less than the requested floor", async () => {
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "86", priceImpactPct: "0" }),
    });
    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: USDY,
        owner: OWNER,
        amount: "100",
        minSharesOut: "87",
      })
    ).rejects.toMatchObject({ code: "DEPOSIT_REFUSED" });
  });

  it("derives the tolerance from the quote and proves the leg covers the floor", async () => {
    stubTokenAccounts([]); // no USDY account yet: this deposit creates it
    const buildSwapLeg = vi.fn(async (request: { slippageBps: number }) => {
      // ⌊(87.5 − 87)/87.5 × 10⁴⌋ = 57
      expect(request.slippageBps).toBe(57);
      return leg("87.1", "87.5");
    });
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "87.5", priceImpactPct: "0" }),
      buildSwapLeg,
    });

    const plan = await client.buildVaultDeposit(CTX, {
      providerReference: USDY,
      owner: OWNER,
      amount: "100.50",
      minSharesOut: "87.0",
    });

    expect(plan.cluster).toBe("mainnet-beta");
    // Locally-built compute-unit limit first, then the admitted leg.
    expect(plan.instructions[0]?.programAddress).toBe(
      "ComputeBudget111111111111111111111111111111"
    );
    const cuData = Buffer.from(plan.instructions[0]?.data ?? "", "base64");
    expect(cuData.readUInt32LE(1)).toBe(ONDO_SWAP_COMPUTE_UNIT_LIMIT);
    expect(plan.instructions).toHaveLength(2);
    expect(plan.lookupTables).toEqual(["9jQqxu5N6bV1qkh1Yv5F6zSMDNFCV2eqRV8HqvcHhk9V"]);
    expect(plan.assetIdentity).toEqual({ depositTokenMint: USDC, shareMint: USDY });
    // Canonicalized to what the swap encodes: trailing zeroes dropped.
    expect(plan.accepted).toEqual({ amount: "100.5", minSharesOut: "87" });
    await assertFireblocksProposal(plan, OWNER);
    expect(plan.createsShareAccount).toBe(true);
  });

  it("retries once at zero tolerance when the built floor lands short", async () => {
    stubTokenAccounts(["1"]);
    const buildSwapLeg = vi
      .fn<EarnSwapPort["buildSwapLeg"]>()
      .mockResolvedValueOnce(leg("86.9"))
      .mockResolvedValueOnce(leg("87.2"));
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "87.5", priceImpactPct: "0" }),
      buildSwapLeg,
    });

    const plan = await client.buildVaultDeposit(CTX, {
      providerReference: USDY,
      owner: OWNER,
      amount: "100",
      minSharesOut: "87",
    });

    expect(buildSwapLeg).toHaveBeenCalledTimes(2);
    expect(buildSwapLeg.mock.calls[1]?.[0]?.slippageBps).toBe(0);
    expect(plan.createsShareAccount).toBe(false);
  });

  it("reports ATA rent when only a non-associated USDY account exists", async () => {
    stubAccounts([tokenAccount("1000000", USDC)]);
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "87.5", priceImpactPct: "0" }),
      buildSwapLeg: async () => leg("87.1"),
    });
    const plan = await client.buildVaultDeposit(CTX, {
      providerReference: USDY,
      owner: OWNER,
      amount: "100",
      minSharesOut: "87",
    });
    expect(plan.createsShareAccount).toBe(true);
  });

  it("refuses when even zero tolerance cannot reach the floor", async () => {
    stubTokenAccounts(["1"]);
    const buildSwapLeg = vi.fn<EarnSwapPort["buildSwapLeg"]>().mockResolvedValue(leg("86.9"));
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "87.5", priceImpactPct: "0" }),
      buildSwapLeg,
    });

    await expect(
      client.buildVaultDeposit(CTX, {
        providerReference: USDY,
        owner: OWNER,
        amount: "100",
        minSharesOut: "87",
      })
    ).rejects.toMatchObject({ code: "DEPOSIT_REFUSED" });
    expect(buildSwapLeg).toHaveBeenCalledTimes(2);
  });
});

describe("buildVaultWithdrawal", () => {
  it("refuses a withdrawal without a slippage floor", async () => {
    const client = makeClient({});
    await expect(
      client.buildVaultWithdrawal(CTX, { providerReference: USDY, owner: OWNER, shares: "50" })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it("builds the reverse swap and reports share-scale accepted amounts", async () => {
    const buildSwapLeg = vi.fn(async (request: { inputMint: string; outputMint: string }) => {
      expect(request.inputMint).toBe(USDY);
      expect(request.outputMint).toBe(USDC);
      return leg("57.05", "57.1");
    });
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "57.1", priceImpactPct: "0" }),
      buildSwapLeg,
    });

    const plan = await client.buildVaultWithdrawal(CTX, {
      providerReference: USDY,
      owner: OWNER,
      shares: "50",
      minAmountOut: "57",
    });

    expect(plan.assetIdentity).toEqual({ depositTokenMint: USDC, shareMint: USDY });
    expect(plan.accepted).toEqual({ shares: "50", minAmountOut: "57" });
    await assertFireblocksProposal(plan, OWNER);
    expect(plan.createsShareAccount).toBeUndefined();
  });
});

describe("quotes", () => {
  it("quotes a deposit in shares and a withdrawal in assets", async () => {
    const quoteSwap = vi.fn(
      async (request: {
        inputMint: string;
      }): Promise<{ outAmount: string; priceImpactPct: string }> =>
        request.inputMint === USDC
          ? { outAmount: "87.3", priceImpactPct: "0" }
          : { outAmount: "114.5", priceImpactPct: "0" }
    );
    const client = makeClient({ quoteSwap });

    const deposit = await client.quoteVaultDeposit(CTX, {
      providerReference: USDY,
      amount: "100",
    });
    expect(deposit).toEqual({ sharesOut: "87.3", shareDecimals: 6, blockingIssues: [] });

    const exit = await client.quoteVaultWithdrawal(CTX, {
      providerReference: USDY,
      shares: "100",
    });
    expect(exit).toEqual({ assetsOut: "114.5", assetDecimals: 6, blockingIssues: [] });
  });
});

describe("readVaultPositions", () => {
  it("sums exact raw balances and values them through the exit quote", async () => {
    stubTokenAccounts(["1000000", "2500000"]);
    const client = makeClient({
      quoteSwap: async () => ({ outAmount: "4.006", priceImpactPct: "0" }),
    });

    const positions = await client.readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [],
    });

    expect(positions).toEqual([
      {
        providerReference: USDY,
        owner: OWNER,
        cluster: "mainnet-beta",
        shares: "3.5",
        withdrawableShares: "1",
        tokenValue: "4.006",
        tokenMint: USDC,
        shareMint: USDY,
      },
    ]);
  });

  it.each(["frozen", "non-associated"])(
    "preserves %s holdings without promising an executable exit",
    async (kind) => {
      stubAccounts([
        tokenAccount(
          "1000000",
          kind === "frozen" ? USDY_ATA : USDC,
          kind === "frozen" ? "frozen" : "initialized"
        ),
      ]);
      const positions = await makeClient({}).readVaultPositions(CTX, {
        owner: OWNER,
        providerReferences: [USDY],
      });
      expect(positions[0]?.shares).toBe("1");
      expect(positions[0]?.withdrawableShares).toBe("0");
    }
  );

  it.each(["owner", "mint", "program", "decimals", "state", "overflow", "duplicate", "shape"])(
    "refuses untrustworthy %s data instead of fabricating a balance",
    async (field) => {
      const account = tokenAccount("1000000");
      const info = account.account.data.parsed.info;
      if (field === "owner") info.owner = USDC;
      if (field === "mint") info.mint = USDC;
      if (field === "program") account.account.owner = USDC;
      if (field === "decimals") info.tokenAmount.decimals = 9;
      if (field === "state") info.state = "uninitialized";
      if (field === "overflow") info.tokenAmount.amount = "18446744073709551616";
      stubAccounts(field === "shape" ? {} : field === "duplicate" ? [account, account] : [account]);
      await expect(
        makeClient({}).readVaultPositions(CTX, { owner: OWNER, providerReferences: [USDY] })
      ).rejects.toMatchObject({ code: "POSITION_UNREADABLE" });
    }
  );

  it("refuses an aggregate balance above the mint supply range", async () => {
    stubTokenAccounts(["18446744073709551615", "1"]);
    await expect(
      makeClient({}).readVaultPositions(CTX, { owner: OWNER, providerReferences: [USDY] })
    ).rejects.toMatchObject({ code: "POSITION_UNREADABLE" });
  });

  it("retains exact balances above the safe integer range", async () => {
    stubTokenAccounts(["9007199254740993"]);
    const positions = await makeClient({}).readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [USDY],
    });
    expect(positions[0]?.shares).toBe("9007199254.740993");
    expect(positions[0]?.withdrawableShares).toBe("9007199254.740993");
  });

  it("keeps the holding when the valuation fails", async () => {
    stubTokenAccounts(["1000000"]);
    const client = makeClient({
      quoteSwap: async () => {
        throw new Error("quote outage");
      },
    });

    const positions = await client.readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [USDY],
    });

    expect(positions).toHaveLength(1);
    expect(positions[0]?.shares).toBe("1");
    expect(positions[0]?.tokenValue).toBeUndefined();
  });

  it("drops zero balances from a full-shelf read but reports them when asked", async () => {
    stubTokenAccounts([]);
    const client = makeClient({});

    expect(await client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [] })).toEqual(
      []
    );

    const explicit = await client.readVaultPositions(CTX, {
      owner: OWNER,
      providerReferences: [USDY],
    });
    expect(explicit[0]?.shares).toBe("0");
    expect(explicit[0]?.tokenValue).toBe("0");
  });

  it("refuses a balance the RPC cannot state exactly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { value: [{ account: { data: { parsed: { info: { tokenAmount: {} } } } } }] },
        })
      )
    );
    const client = makeClient({});
    await expect(
      client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [USDY] })
    ).rejects.toMatchObject({ code: "POSITION_UNREADABLE" });
  });

  it("fails closed on a sandbox request: devnet has no deployment", async () => {
    const client = makeClient({});
    await expect(
      client.readVaultPositions(
        { env: {}, environment: "sandbox" },
        { owner: OWNER, providerReferences: [] }
      )
    ).rejects.toBeInstanceOf(SdpOndoError);
  });
});

describe("readVaultPositionsForOwners", () => {
  type ChainAccount = ReturnType<typeof tokenAccount>;
  const wallet = (seed: number) => getAddressDecoder().decode(new Uint8Array(32).fill(seed));
  const ata = (owner: string) => deriveAssociatedTokenAddress(owner, USDY, TOKEN_PROGRAM);
  const holdingsOf = (owners: readonly string[]) =>
    owners.map((owner) => ({ owner, providerReference: USDY }));
  const holder = async (owner: string, amount: string, state = "initialized") =>
    tokenAccount(amount, await ata(owner), state, owner);
  const valuedAtTwice = async ({ amount }: { amount: string }) => ({
    outAmount: formatDecimalAmount(parseDecimalAmount(amount, 6) * 2n, 6),
    priceImpactPct: "0",
  });
  const snapshot = (
    owner: string,
    shares: string,
    withdrawableShares: string,
    tokenValue: string
  ) => ({
    providerReference: USDY,
    owner,
    cluster: "mainnet-beta",
    shares,
    withdrawableShares,
    tokenValue,
    tokenMint: USDC,
    shareMint: USDY,
  });
  const unvaluedSnapshot = (owner: string) => {
    const { tokenValue: _unvalued, ...unvalued } = snapshot(owner, "1", "1", "2");
    return unvalued;
  };

  function rpcCall(init: RequestInit | undefined): { method: string; params: unknown[] } {
    if (typeof init?.body !== "string") throw new Error("expected a JSON-RPC body");
    const body: unknown = JSON.parse(init.body);
    if (
      typeof body !== "object" ||
      body === null ||
      !("method" in body) ||
      !("params" in body) ||
      typeof body.method !== "string" ||
      !Array.isArray(body.params)
    ) {
      throw new Error("expected a JSON-RPC request");
    }
    return { method: body.method, params: body.params };
  }

  function fakeChain(accounts: readonly ChainAccount[], answer = (values: unknown[]) => values) {
    const byAddress = new Map(accounts.map((entry) => [entry.pubkey, entry.account]));
    const sent: Array<{ method: string; accounts: string[] }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const { method, params } = rpcCall(init);
        const [first] = params;
        if (method === "getTokenAccountsByOwner" && typeof first === "string") {
          sent.push({ method, accounts: [first] });
          const listed = accounts.filter(
            (entry) =>
              entry.account.owner === TOKEN_PROGRAM &&
              entry.account.data.parsed.info.owner === first
          );
          return Response.json({ jsonrpc: "2.0", id: 1, result: { value: answer(listed) } });
        }
        if (method !== "getMultipleAccounts" || !Array.isArray(first)) {
          throw new Error(`unexpected RPC request ${method}`);
        }
        const addresses = first.map(String);
        sent.push({ method, accounts: addresses });
        const values = addresses.map((address) => {
          const account = byAddress.get(address);
          return account === undefined ? null : account;
        });
        return Response.json({ jsonrpc: "2.0", id: 1, result: { value: answer(values) } });
      })
    );
    return sent;
  }

  it("reads 150 owners in two getMultipleAccounts requests and lists no token accounts", async () => {
    const owners = Array.from({ length: 150 }, (_, index) => wallet(index + 1));
    const sent = fakeChain(await Promise.all(owners.map((owner) => holder(owner, "1000000"))));

    const read = await makeClient({ quoteSwap: valuedAtTwice }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf(owners),
    });

    expect(sent.map(({ method, accounts }) => `${method} ${accounts.length}`).sort()).toEqual([
      "getMultipleAccounts 100",
      "getMultipleAccounts 50",
    ]);
    expect(read.snapshots).toHaveLength(150);
  });

  it("answers each owner as the single read does, an owner without an account reading zero", async () => {
    const [funded, empty] = [wallet(1), wallet(2)];
    fakeChain([await holder(OWNER, "1000000"), await holder(funded, "2500000")]);
    const client = makeClient({ quoteSwap: valuedAtTwice });
    const owners = [OWNER, funded, empty];

    const read = await client.readVaultPositionsForOwners(CTX, { holdings: holdingsOf(owners) });

    expect(read).toEqual({
      snapshots: [
        snapshot(OWNER, "1", "1", "2"),
        snapshot(funded, "2.5", "2.5", "5"),
        snapshot(empty, "0", "0", "0"),
      ],
      failures: [],
    });
    const single = await Promise.all(
      owners.map((owner) => client.readVaultPositions(CTX, { owner, providerReferences: [USDY] }))
    );
    expect(read.snapshots).toEqual(single.flat());
  });

  it("counts a frozen associated account in shares but not in withdrawable shares", async () => {
    fakeChain([await holder(OWNER, "1000000", "frozen")]);

    const read = await makeClient({ quoteSwap: valuedAtTwice }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf([OWNER]),
    });

    expect(read.snapshots).toEqual([snapshot(OWNER, "1", "0", "2")]);
  });

  it.each([
    [
      "held by another wallet",
      (account: ChainAccount) => {
        account.account.data.parsed.info.owner = wallet(9);
      },
    ],
    [
      "the Token program does not own",
      (account: ChainAccount) => {
        account.account.owner = "11111111111111111111111111111111";
      },
    ],
  ])("reads an associated account %s as zero, as the single read does", async (_kind, reassign) => {
    const account = await holder(OWNER, "1000000");
    reassign(account);
    fakeChain([account]);
    const client = makeClient({ quoteSwap: valuedAtTwice });

    const read = await client.readVaultPositionsForOwners(CTX, { holdings: holdingsOf([OWNER]) });

    expect(read.snapshots).toEqual([snapshot(OWNER, "0", "0", "0")]);
    expect(
      await client.readVaultPositions(CTX, { owner: OWNER, providerReferences: [USDY] })
    ).toEqual(read.snapshots);
  });

  it.each(["missing", "not an address"])(
    "fails a holding whose token account owner is %s instead of reading it as zero",
    async (kind) => {
      const malformed = wallet(2);
      const account = await holder(malformed, "1000000");
      const info = account.account.data.parsed.info;
      if (kind === "missing") Reflect.deleteProperty(info, "owner");
      else info.owner = "not-an-address";
      fakeChain([await holder(OWNER, "1000000"), account]);

      const read = await makeClient({ quoteSwap: valuedAtTwice }).readVaultPositionsForOwners(CTX, {
        holdings: holdingsOf([OWNER, malformed]),
      });

      expect(read).toEqual({
        snapshots: [snapshot(OWNER, "1", "1", "2")],
        failures: [
          {
            owner: malformed,
            providerReference: USDY,
            cause: expect.objectContaining({ code: "POSITION_UNREADABLE" }),
          },
        ],
      });
    }
  );

  it("keeps at most eight exit quotes in flight across concurrent requests", async () => {
    const owners = Array.from({ length: 150 }, (_, index) => wallet(index + 1));
    fakeChain(await Promise.all(owners.map((owner) => holder(owner, "1000000"))));
    let inFlight = 0;
    let mostInFlight = 0;
    const quoteSwap = vi.fn(async () => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { outAmount: "2", priceImpactPct: "0" };
    });

    await makeClient({ quoteSwap }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf(owners),
    });

    expect(quoteSwap).toHaveBeenCalledTimes(150);
    expect(mostInFlight).toBe(8);
  });

  it("starts no queued exit quote once the read's deadline has passed", async () => {
    const owners = Array.from({ length: 10 }, (_, index) => wallet(index + 1));
    fakeChain(await Promise.all(owners.map((owner) => holder(owner, "1000000"))));
    const expiry = new Error("deadline passed");
    let expired = false;
    let settle = () => {};
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const quoteSwap = vi.fn(async () => {
      await gate;
      return { outAmount: "2", priceImpactPct: "0" };
    });

    const read = makeClient({ quoteSwap }, () => {
      if (expired) throw expiry;
    }).readVaultPositionsForOwners(CTX, { holdings: holdingsOf(owners) });
    await vi.waitFor(() => expect(quoteSwap).toHaveBeenCalledTimes(8));
    expired = true;
    settle();

    await expect(read).rejects.toBe(expiry);
    expect(quoteSwap).toHaveBeenCalledTimes(8);
  });

  it("returns every balance, and the values already quoted, when exit quotes run out of time", async () => {
    const callerDeadlineMs = 20_000;
    const budget = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms < callerDeadlineMs ? budget.signal : nativeTimeout(ms)
    );
    const stalled = Array.from({ length: 11 }, (_, index) => wallet(index + 1));
    fakeChain([
      await holder(OWNER, "2500000"),
      ...(await Promise.all(stalled.map((owner) => holder(owner, "1000000")))),
    ]);
    const quoteSwap = vi.fn((request: { amount: string }) =>
      request.amount === "2.5" ? valuedAtTwice(request) : new Promise<never>(() => {})
    );

    const read = makeClient({ quoteSwap }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf([OWNER, ...stalled]),
    });
    await vi.waitFor(() => expect(quoteSwap).toHaveBeenCalledTimes(9));
    budget.abort();

    expect(await read).toEqual({
      snapshots: [snapshot(OWNER, "2.5", "2.5", "5"), ...stalled.map(unvaluedSnapshot)],
      failures: [],
    });
    expect(quoteSwap).toHaveBeenCalledTimes(9);
  });

  it("sends no quote for an owner with a zero balance", async () => {
    const empty = wallet(2);
    fakeChain([await holder(OWNER, "1000000"), await holder(empty, "0")]);
    const quoteSwap = vi.fn(valuedAtTwice);

    const read = await makeClient({ quoteSwap }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf([OWNER, empty, wallet(3)]),
    });

    expect(quoteSwap.mock.calls.map(([request]) => request.amount)).toEqual(["1"]);
    expect(read.snapshots.map((position) => position.tokenValue)).toEqual(["2", "0", "0"]);
  });

  it("leaves only the snapshot whose quote failed without a value", async () => {
    const funded = wallet(1);
    fakeChain([await holder(OWNER, "1000000"), await holder(funded, "2500000")]);
    const quoteSwap = async (request: { amount: string }) => {
      if (request.amount === "1") throw new Error("quote outage");
      return valuedAtTwice(request);
    };

    const read = await makeClient({ quoteSwap }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf([OWNER, funded]),
    });

    expect(read).toEqual({
      snapshots: [unvaluedSnapshot(OWNER), snapshot(funded, "2.5", "2.5", "5")],
      failures: [],
    });
  });

  it("fails only the holdings it cannot read and returns the rest", async () => {
    const [funded, malformed] = [wallet(1), wallet(2)];
    const unreadable = await holder(malformed, "1000000");
    unreadable.account.data.parsed.info.tokenAmount.decimals = 9;
    fakeChain([await holder(funded, "2500000"), unreadable]);

    const read = await makeClient({ quoteSwap: valuedAtTwice }).readVaultPositionsForOwners(CTX, {
      holdings: [
        { owner: funded, providerReference: USDC },
        { owner: malformed, providerReference: USDY },
        { owner: funded, providerReference: USDY },
      ],
    });

    expect(read).toEqual({
      snapshots: [snapshot(funded, "2.5", "2.5", "5")],
      failures: [
        {
          owner: funded,
          providerReference: USDC,
          cause: expect.objectContaining({ code: "UNSUPPORTED_VAULT" }),
        },
        {
          owner: malformed,
          providerReference: USDY,
          cause: expect.objectContaining({ code: "POSITION_UNREADABLE" }),
        },
      ],
    });
  });

  it.each([
    ["short", (values: unknown[]) => values.slice(1)],
    ["unreadable", (values: unknown[]) => values.map(() => 7)],
  ])("rejects every holding of a %s RPC answer as unreadable", async (_kind, answer) => {
    const sent = fakeChain(
      [await holder(OWNER, "1000000"), await holder(wallet(1), "2500000")],
      answer
    );

    const read = makeClient({ quoteSwap: valuedAtTwice }).readVaultPositionsForOwners(CTX, {
      holdings: holdingsOf([OWNER, wallet(1)]),
    });

    await expect(read).rejects.toBeInstanceOf(SdpOndoError);
    await expect(read).rejects.toMatchObject({ code: "POSITION_UNREADABLE" });
    expect(sent.map(({ method }) => method)).toEqual(["getMultipleAccounts"]);
  });
});

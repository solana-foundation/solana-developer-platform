import { PartialEarnVaultPositionReadError } from "@sdp/earn/errors";
import type {
  EarnRuntimeContext,
  EarnVaultOwnerBatchProvider,
  EarnVaultOwnerPositionsInput,
  EarnVaultOwnerPositionsRead,
  EarnVaultPositionInput,
  EarnVaultPositionSnapshot,
} from "@sdp/earn/types";
import {
  currentMinimumRpcSlot,
  observeRpcRead,
  prepareRpcRead,
  readFloor,
  withRpcReadContext,
} from "@sdp/rpc/read-context";
import { runInClusterScope } from "@sdp/rpc/scope";
import { createRpcFromTransport, getAccountInfo } from "@sdp/rpc/solana";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { type Address, address, type RpcTransport } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "@/routes/earn/context";
import { createVaultDeadline, VaultDeadline } from "@/services/earn/vault-deadline";
import { createVaultRpcFailover } from "@/services/earn/vault-rpc-failover";
import { installLogLineCapture } from "@/test/helpers/log-lines";
import { required } from "@/test/helpers/required";
import { rpcHttpError } from "@/test/helpers/rpc-errors";
import {
  closeEmptyHydratedPositions,
  describeHydrationFailure,
  type HydratableVaultPosition,
  type HydratedVaultPositionValue,
  hydratedHoldingTokenValue,
  hydrateVaultPositions as hydrateUnscoped,
  markVaultPositionRowsRead,
  vaultPositionDiscoveryScope,
} from "./vault-position-hydration";

/** One hydration in the cluster scope its request opens for `environment`. */
function hydrateVaultPositions(
  c: Parameters<typeof hydrateUnscoped>[0],
  environment: SdpEnvironment,
  positions: Parameters<typeof hydrateUnscoped>[1],
  options: Parameters<typeof hydrateUnscoped>[2]
): ReturnType<typeof hydrateUnscoped> {
  return runInClusterScope({ projectId: null, environment }, () =>
    hydrateUnscoped(c, positions, options)
  );
}

const mocks = vi.hoisted(() => ({
  readVaultPositions: vi.fn(),
  readVaultPositionsForOwners: vi.fn(),
  resolveClient: vi.fn(),
}));
vi.mock("@/services/earn/execution-registry", () => ({
  resolveVaultDirectClient: mocks.resolveClient,
}));
vi.mock("@/services/earn/vault-deadline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/earn/vault-deadline")>();
  return { ...actual, createVaultDeadline: vi.fn(actual.createVaultDeadline) };
});

const WYLDS = "8fr7WGTVFszfyNWRMXj6fRjZZAnDwmXwEpCrtzmUkdih";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

describe("closeEmptyHydratedPositions", () => {
  it("keeps a position whose shares are gone while its par intermediate remains", async () => {
    const positions = [
      { id: "residual", closedAt: null, updatedAt: "2026-09-29T00:00:00.000Z" },
      { id: "empty", closedAt: null, updatedAt: "2026-09-29T00:00:00.000Z" },
    ];
    const live = new Map<string, HydratedVaultPositionValue>([
      [
        "residual",
        {
          shares: "0",
          withdrawableShares: "0",
          tokenValue: "0",
          parIntermediate: {
            mint: WYLDS,
            amount: "2000",
            withdrawableAmount: "2000",
            tokenValue: "2000",
          },
        },
      ],
      ["empty", { shares: "0", withdrawableShares: "0", tokenValue: "0" }],
    ]);
    const close = vi.fn(async () => true);

    await closeEmptyHydratedPositions(close, positions, live);

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith("empty", "2026-09-29T00:00:00.000Z");
  });

  it("bounds close-out writes while still attempting every empty position", async () => {
    const positions = Array.from({ length: 20 }, (_, index) => ({
      id: `position_${index}`,
      closedAt: null,
      updatedAt: `2026-09-22T00:00:${String(index).padStart(2, "0")}.000Z`,
    }));
    const live = new Map<string, HydratedVaultPositionValue>(
      positions.map((position) => [
        position.id,
        { shares: "0", withdrawableShares: "0", tokenValue: "0" },
      ])
    );
    let active = 0;
    let maximum = 0;
    const close = vi.fn(async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return true;
    });

    await closeEmptyHydratedPositions(close, positions, live);

    expect(close).toHaveBeenCalledTimes(20);
    expect(maximum).toBe(8);
  });
});

describe("hydratedHoldingTokenValue", () => {
  it("adds the par intermediate to the shares' value and never invents one", () => {
    const intermediate = {
      mint: WYLDS,
      amount: "2000",
      withdrawableAmount: "2000",
      tokenValue: "2000",
    };
    expect(
      hydratedHoldingTokenValue({
        shares: "80",
        withdrawableShares: "80",
        tokenValue: "100.5",
        parIntermediate: intermediate,
      })
    ).toBe("2100.5");
    expect(
      hydratedHoldingTokenValue({ shares: "80", withdrawableShares: "80", tokenValue: "100.5" })
    ).toBe("100.5");
    expect(
      hydratedHoldingTokenValue({
        shares: "80",
        withdrawableShares: "80",
        tokenValue: undefined,
        parIntermediate: intermediate,
      })
    ).toBeUndefined();
    expect(hydratedHoldingTokenValue(undefined)).toBeUndefined();
  });
});

describe("describeHydrationFailure", () => {
  it("flattens a fan-out failure down to its socket cause, without the endpoint or owner", () => {
    const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const failure = Object.assign(
      new Error("Veda could not read 1 of 1 requested vault positions", {
        cause: new AggregateError(
          [
            new Error(`Veda vault vault_1 read failed for ${OWNER}`, {
              cause: new Error(
                "request to https://rpc.example.invalid/PATH_KEY?api-key=QUERY_KEY failed",
                { cause: new TypeError("fetch failed", { cause: socket }) }
              ),
            }),
          ],
          "Veda vault position reads failed"
        ),
      }),
      { name: "SdpVedaError", code: "VAULT_UNREADABLE" }
    );

    const chain = describeHydrationFailure(failure, OWNER);

    expect(chain).toEqual([
      "SdpVedaError[VAULT_UNREADABLE]: Veda could not read 1 of 1 requested vault positions",
      "AggregateError: Veda vault position reads failed",
      "Error: Veda vault vault_1 read failed for [owner]",
      "Error: request to [url] failed",
      "TypeError: fetch failed",
      "Error[UND_ERR_SOCKET]: other side closed",
    ]);
    expect(JSON.stringify(chain)).not.toMatch(/PATH_KEY|QUERY_KEY/);
  });

  it("drops a bare query string, clips long text, and stops at a cycle", () => {
    const cyclic = new Error("rpc.example.invalid/?api-key=QUERY_KEY refused");
    cyclic.cause = cyclic;
    expect(describeHydrationFailure(cyclic)).toEqual([
      "Error: rpc.example.invalid/[query] refused",
    ]);
    expect(describeHydrationFailure(new Error("x".repeat(1_000)))).toEqual([
      `Error: ${"x".repeat(293)}...`,
    ]);
  });
});

const OTHER_OWNER = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const TOKEN = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const SHARE = SOL_MINT;
const VALUE = { shares: "2", withdrawableShares: "2", tokenValue: "2.5" };
const EMPTY = { shares: "0", withdrawableShares: "0", tokenValue: "0" };

const context = (): Pick<AppContext, "env"> => ({
  env: { ENVIRONMENT: "development", API_VERSION: "test" },
});
const holding = (
  id: string,
  providerReference: string,
  ownerAddress = OWNER
): HydratableVaultPosition => ({
  id,
  provider: "kamino",
  providerReference,
  ownerAddress,
  tokenMint: TOKEN,
  shareMint: SHARE,
});
const snapshot = (
  owner: string,
  providerReference: string,
  fields: Partial<EarnVaultPositionSnapshot> = {}
): EarnVaultPositionSnapshot => ({
  providerReference,
  owner,
  cluster: "devnet",
  tokenMint: TOKEN,
  shareMint: SHARE,
  ...VALUE,
  ...fields,
});

describe("hydrateVaultPositions shares identical provider reads in flight", () => {
  /**
   * Run `read` while the devnet managed pool names `endpointUrl`. The share key is
   * taken synchronously, so the pool is restored before any other read starts.
   */
  function withDevnetPool<T>(endpointUrl: string, read: () => T): T {
    vi.stubEnv("SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", endpointUrl);
    try {
      return read();
    } finally {
      vi.unstubAllEnvs();
    }
  }

  /** Provider reads that settle only when told to, answering every reference asked for. */
  function heldReads() {
    const pending: Array<{
      input: EarnVaultPositionInput;
      release: (value?: typeof VALUE) => void;
      fail: (error: Error) => void;
    }> = [];
    mocks.readVaultPositions.mockImplementation(
      (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) =>
        new Promise<EarnVaultPositionSnapshot[]>((resolve, reject) => {
          pending.push({
            input,
            release: (value = VALUE) =>
              resolve(
                input.providerReferences.map((reference) => snapshot(input.owner, reference, value))
              ),
            fail: reject,
          });
        })
    );
    return pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveClient.mockReturnValue({ readVaultPositions: mocks.readVaultPositions });
  });

  it("discovers one provider-owner scope without zero-filling absent known holdings", async () => {
    const transport: RpcTransport = async <T>() =>
      ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 201 }, value: null } }) as T;
    const rpc = createRpcFromTransport(transport, { wrapTransport: withRpcReadContext });
    mocks.readVaultPositions.mockImplementation(async () => {
      await getAccountInfo(rpc, OWNER as Address);
      return [snapshot(OWNER, "vault-a")];
    });
    const observations = {
      completedScopes: new Set<string>(),
      rejectedPositionIds: new Set<string>(),
    };
    const live = await hydrateVaultPositions(
      context(),
      "sandbox",
      [holding("p1", "vault-a"), holding("p2", "vault-b")],
      {
        sourceType: "wallet",
        rowsReadAt: markVaultPositionRowsRead(),
        discoverAll: true,
        discoveryObservations: observations,
        minimumSlotByPositionId: new Map([
          ["p1", 100],
          ["p2", 200],
        ]),
      }
    );
    expect(mocks.readVaultPositions).toHaveBeenCalledTimes(1);
    expect(mocks.readVaultPositions).toHaveBeenCalledWith(expect.anything(), {
      owner: OWNER,
      providerReferences: [],
    });
    expect(live.get("p1")).toEqual({ ...VALUE, slots: { oldest: 201, newest: 201 } });
    expect(live.has("p2")).toBe(false);
    expect(observations.completedScopes.has(vaultPositionDiscoveryScope("kamino", OWNER))).toBe(
      true
    );
    expect(observations.rejectedPositionIds.size).toBe(0);
  });

  it.each([201, 200, null])(
    "preserves partial discoveries only with a verified bank slot (%s)",
    async (bank) => {
      const transport: RpcTransport = async <T>() =>
        // SAFETY: this test responds only to the getAccountInfo RPC below.
        ({ jsonrpc: "2.0", id: 1, result: { context: { slot: bank }, value: null } }) as T;
      const rpc = createRpcFromTransport(transport, { wrapTransport: withRpcReadContext });
      mocks.readVaultPositions.mockImplementation(async () => {
        if (bank !== null) await getAccountInfo(rpc, address(OWNER));
        throw new PartialEarnVaultPositionReadError(
          [snapshot(OWNER, "vault-a")],
          [{ providerReference: "vault-b", cause: new Error("Unavailable") }]
        );
      });
      const observations = {
        completedScopes: new Set<string>(),
        rejectedPositionIds: new Set<string>(),
      };
      const live = await hydrateVaultPositions(
        context(),
        "sandbox",
        [holding("p1", "vault-a"), holding("p2", "vault-b")],
        {
          sourceType: "wallet",
          rowsReadAt: markVaultPositionRowsRead(),
          discoverAll: true,
          discoveryObservations: observations,
          minimumSlotByPositionId: new Map([["p1", 201]]),
        }
      );
      const available = bank === 201;
      expect(live.get("p1")).toEqual(
        available ? { ...VALUE, slots: { oldest: 201, newest: 201 } } : undefined
      );
      expect(live.has("p2")).toBe(false);
      expect(observations.completedScopes.has(vaultPositionDiscoveryScope("kamino", OWNER))).toBe(
        available
      );
      expect(observations.rejectedPositionIds).toEqual(new Set(available ? ["p2"] : []));
    }
  );

  it("keeps failed and mismatched discovery observations unavailable", async () => {
    const observations = {
      completedScopes: new Set<string>(),
      rejectedPositionIds: new Set<string>(),
    };
    mocks.readVaultPositions.mockResolvedValue([snapshot(OTHER_OWNER, "vault-a")]);
    const options = {
      sourceType: "wallet" as const,
      rowsReadAt: markVaultPositionRowsRead(),
      discoverAll: true,
      discoveryObservations: observations,
    };
    expect(
      (await hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], options)).size
    ).toBe(0);
    expect(observations.rejectedPositionIds.has("p1")).toBe(true);
    observations.completedScopes.clear();
    mocks.readVaultPositions.mockRejectedValue(new Error("Provider unavailable"));
    expect(
      (await hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], options)).size
    ).toBe(0);
    expect(observations.completedScopes.size).toBe(0);
  });

  it("serves overlapping identical refreshes, in any reference order, from one provider read", async () => {
    const pending = heldReads();
    const positions = [holding("p1", "vault-a"), holding("p2", "vault-b")];
    // Both callers read their rows before either provider read started.
    const rowsReadAt = markVaultPositionRowsRead();

    const first = hydrateVaultPositions(context(), "sandbox", positions, {
      sourceType: "wallet",
      rowsReadAt,
    });
    const second = hydrateVaultPositions(context(), "sandbox", [...positions].reverse(), {
      sourceType: "address",
      rowsReadAt,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.input.providerReferences).toEqual(["vault-a", "vault-b"]);
    for (const read of pending) read.release();

    const expected = new Map([
      ["p1", VALUE],
      ["p2", VALUE],
    ]);
    await expect(first).resolves.toEqual(expected);
    await expect(second).resolves.toEqual(expected);
  });

  it("never shares across a different environment, RPC endpoint, owner, reference set or minimum slot", async () => {
    const pending = heldReads();
    const options = { sourceType: "wallet" as const, rowsReadAt: markVaultPositionRowsRead() };
    const reads = [
      hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], options),
      hydrateVaultPositions(context(), "production", [holding("p1", "vault-a")], options),
      withDevnetPool("https://devnet.rpc.invalid/?api-key=KEY", () =>
        hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], options)
      ),
      hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a", OTHER_OWNER)], options),
      hydrateVaultPositions(
        context(),
        "sandbox",
        [holding("p1", "vault-a"), holding("p3", "vault-c")],
        options
      ),
      hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], {
        ...options,
        minimumSlotByPositionId: new Map([["p1", 101]]),
      }),
    ];
    expect(pending).toHaveLength(6);
    for (const read of pending) read.release();
    await Promise.all(reads);
  });

  it("runs every provider read under the caller's rows floor", async () => {
    const floors: Array<number | undefined> = [];
    mocks.readVaultPositions.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) => {
        floors.push(readFloor());
        return input.providerReferences.map((reference) => snapshot(input.owner, reference));
      }
    );
    const rowsReadAt = markVaultPositionRowsRead();

    await hydrateVaultPositions(
      context(),
      "sandbox",
      [holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)],
      { sourceType: "wallet", rowsReadAt }
    );

    expect(floors).toEqual([rowsReadAt, rowsReadAt]);
  });

  it("is not a cache: the next refresh reads again", async () => {
    const pending = heldReads();
    const first = hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
    });
    pending[0]?.release();
    await first;
    const second = hydrateVaultPositions(context(), "sandbox", [holding("p1", "vault-a")], {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
    });
    expect(pending).toHaveLength(2);
    pending[1]?.release();
    await expect(second).resolves.toEqual(new Map([["p1", VALUE]]));
  });

  it("shares a failure only with the callers already waiting on it", async () => {
    const pending = heldReads();
    const positions = [holding("p1", "vault-a")];
    const options = { sourceType: "wallet" as const, rowsReadAt: markVaultPositionRowsRead() };
    const first = hydrateVaultPositions(context(), "sandbox", positions, options);
    const second = hydrateVaultPositions(context(), "sandbox", positions, options);
    pending[0]?.fail(new Error("socket hang up"));
    await expect(first).resolves.toEqual(new Map());
    await expect(second).resolves.toEqual(new Map());

    const third = hydrateVaultPositions(context(), "sandbox", positions, {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
    });
    expect(pending).toHaveLength(2);
    pending[1]?.release();
    await expect(third).resolves.toEqual(new Map([["p1", VALUE]]));
  });

  it("lets a joiner give up at its own deadline while the first caller's read goes on", async () => {
    const pending = heldReads();
    vi.mocked(createVaultDeadline)
      .mockReturnValueOnce(new VaultDeadline(20_000))
      .mockReturnValueOnce(new VaultDeadline(20));
    const positions = [holding("p1", "vault-a")];
    const options = { sourceType: "wallet" as const, rowsReadAt: markVaultPositionRowsRead() };
    const first = hydrateVaultPositions(context(), "sandbox", positions, options);
    const second = hydrateVaultPositions(context(), "sandbox", positions, options);

    await expect(second).resolves.toEqual(new Map());
    pending[0]?.release();
    await expect(first).resolves.toEqual(new Map([["p1", VALUE]]));
    expect(pending).toHaveLength(1);
  });

  it("never joins a read that started before its rows were read, so a stale zero cannot close a refilled holding", async () => {
    const pending = heldReads();
    // The stored row and the repository's compare-and-set on `updatedAt`.
    const stored = {
      id: "p1",
      closedAt: null as string | null,
      updatedAt: "2026-10-02T00:00:00.000Z",
    };
    const close = vi.fn(async (positionId: string, observedUpdatedAt: string) => {
      if (positionId !== stored.id || stored.closedAt !== null) return false;
      if (stored.updatedAt !== observedUpdatedAt) return false;
      stored.closedAt = "2026-10-02T00:00:02.000Z";
      return true;
    });
    const positions = [holding("p1", "vault-a")];

    // Request A reads the row, then its provider read starts and is held.
    const rowA = { ...stored };
    const first = hydrateVaultPositions(context(), "sandbox", positions, {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
    });
    expect(pending).toHaveLength(1);

    // A deposit refills the holding, and its settlement bumps `updatedAt`.
    stored.updatedAt = "2026-10-02T00:00:01.000Z";

    // Request B reads the refilled row while A's read is still in flight.
    const rowB = { ...stored };
    const second = hydrateVaultPositions(context(), "sandbox", positions, {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
    });
    expect(pending).toHaveLength(2);

    // A's chain read predates the deposit; B's own read sees it.
    pending[0]?.release(EMPTY);
    pending[1]?.release(VALUE);
    const [liveA, liveB] = await Promise.all([first, second]);
    expect(liveA.get("p1")).toEqual(EMPTY);
    expect(liveB.get("p1")).toEqual(VALUE);

    await closeEmptyHydratedPositions(close, [rowA], liveA);
    await closeEmptyHydratedPositions(close, [rowB], liveB);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(close.mock.results[0]?.value).resolves.toBe(false);
    expect(stored.closedAt).toBeNull();
  });

  it.each([
    [101, { ...VALUE, slots: { oldest: 101, newest: 101 } }],
    [100, undefined],
  ])(
    "shares one minimum-slot scope whose verdict holds for every caller: bank %s",
    async (bank, value) => {
      const requests: unknown[] = [];
      const transport: RpcTransport = async <T>(request: Parameters<RpcTransport>[0]) => {
        requests.push(request.payload);
        return { jsonrpc: "2.0", id: 1, result: { context: { slot: bank }, value: null } } as T;
      };
      const rpc = createRpcFromTransport(transport, { wrapTransport: withRpcReadContext });
      mocks.readVaultPositions.mockImplementation(
        async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) => {
          await getAccountInfo(rpc, input.owner as Address);
          return input.providerReferences.map((reference) => snapshot(input.owner, reference));
        }
      );
      const options = {
        sourceType: "wallet" as const,
        minimumSlotByPositionId: new Map([["p1", 101]]),
        rowsReadAt: markVaultPositionRowsRead(),
      };
      const positions = [holding("p1", "vault-a")];

      const results = await Promise.all([
        hydrateVaultPositions(context(), "sandbox", positions, options),
        hydrateVaultPositions(context(), "sandbox", positions, options),
      ]);

      expect(requests).toHaveLength(1);
      for (const live of results) expect(live.get("p1")).toEqual(value);
    }
  );
});

describe("hydrateVaultPositions reads several owners in one batched provider read", () => {
  const THIRD_OWNER = "8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ";
  const lines = installLogLineCapture();
  const answerHoldings = ({ holdings }: EarnVaultOwnerPositionsInput) => ({
    snapshots: holdings.map(({ owner, providerReference }) => snapshot(owner, providerReference)),
    failures: [],
  });
  const observeAccountsRead = (slot: number) => {
    const request = prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] });
    observeRpcRead(request, { result: { context: { slot } } });
    return { minimumSlot: currentMinimumRpcSlot(), request };
  };
  const batchClient = {
    ownerBatchCoverage: "associated_account_only",
    buildVaultDeposit: vi.fn(),
    readVaultPositions: mocks.readVaultPositions,
    readVaultPositionsForOwners: mocks.readVaultPositionsForOwners,
    sponsoredPrograms: () => [],
  } satisfies Partial<EarnVaultOwnerBatchProvider>;
  const BATCHED: HydratedVaultPositionValue = { ...VALUE, coverage: "associated_account_only" };
  const hydrate = (
    positions: readonly HydratableVaultPosition[],
    options: Partial<Parameters<typeof hydrateUnscoped>[2]> = {}
  ) =>
    hydrateVaultPositions(context(), "sandbox", positions, {
      sourceType: "wallet",
      rowsReadAt: markVaultPositionRowsRead(),
      ...options,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveClient.mockReturnValue(batchClient);
    mocks.readVaultPositions.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) =>
        input.providerReferences.map((reference) => snapshot(input.owner, reference))
    );
    mocks.readVaultPositionsForOwners.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) => answerHoldings(input)
    );
  });

  it("reads two owners' holdings in one call carrying each owner and reference once, and keeps its slot range on every position", async () => {
    mocks.readVaultPositionsForOwners.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) => {
        observeAccountsRead(310);
        observeAccountsRead(300);
        return answerHoldings(input);
      }
    );

    const live = await hydrate([
      holding("p1", "vault-a"),
      holding("p2", "vault-a"),
      holding("p3", "vault-b", OTHER_OWNER),
    ]);

    expect(mocks.readVaultPositionsForOwners).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      holdings: [
        { owner: OWNER, providerReference: "vault-a" },
        { owner: OTHER_OWNER, providerReference: "vault-b" },
      ],
    });
    expect(mocks.readVaultPositions).not.toHaveBeenCalled();
    const value = { ...BATCHED, slots: { oldest: 300, newest: 310 } };
    expect(live).toEqual(
      new Map([
        ["p1", value],
        ["p2", value],
        ["p3", value],
      ])
    );
  });

  it.each([
    { case: "one owner", client: batchClient, owners: [OWNER], discoverAll: false },
    {
      case: "a provider without the batch read",
      client: { readVaultPositions: mocks.readVaultPositions },
      owners: [OWNER, OTHER_OWNER],
      discoverAll: false,
    },
    { case: "discovery", client: batchClient, owners: [OWNER, OTHER_OWNER], discoverAll: true },
  ])("keeps one read per owner for $case", async ({ client, owners, discoverAll }) => {
    mocks.resolveClient.mockReturnValue(client);

    await hydrate(
      owners.map((owner, index) => holding(`p${index}`, "vault-a", owner)),
      { discoverAll }
    );

    expect(mocks.readVaultPositionsForOwners).not.toHaveBeenCalled();
    expect(mocks.readVaultPositions.mock.calls.map(([, input]) => input.owner)).toEqual(owners);
  });

  it("resolves each provider's client once per hydration, on one deadline, for every job it plans", async () => {
    mocks.readVaultPositions.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) => {
        const request = prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] });
        observeRpcRead(request, { result: { context: { slot: 300 } } });
        return input.providerReferences.map((reference) => snapshot(input.owner, reference));
      }
    );

    const live = await hydrate(
      [
        holding("p1", "vault-a"),
        holding("p2", "vault-b", OTHER_OWNER),
        holding("p3", "vault-c", THIRD_OWNER),
        { ...holding("p4", "vault-d"), provider: "veda" },
      ],
      { minimumSlotByPositionId: new Map([["p3", 100]]) }
    );

    expect(mocks.resolveClient.mock.calls.map(([, provider]) => provider)).toEqual([
      "kamino",
      "veda",
    ]);
    expect(new Set(mocks.resolveClient.mock.calls.map(([, , deadline]) => deadline)).size).toBe(1);
    expect(mocks.readVaultPositionsForOwners).toHaveBeenCalledOnce();
    expect(mocks.readVaultPositions.mock.calls.map(([, input]) => input.owner).sort()).toEqual(
      [OWNER, THIRD_OWNER].sort()
    );
    expect(live.size).toBe(4);
  });

  it("reads each minimum slot in its own scope at the caller's commitment, and the rest unscoped", async () => {
    const reads: Array<{ holdings: unknown; minimumSlot: number | undefined; request: unknown }> =
      [];
    mocks.readVaultPositionsForOwners.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) => {
        const request = prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] });
        reads.push({ holdings: input.holdings, minimumSlot: currentMinimumRpcSlot(), request });
        observeRpcRead(request, { result: { context: { slot: 300 } } });
        return answerHoldings(input);
      }
    );

    const live = await hydrate(
      [
        holding("p1", "vault-a"),
        holding("p2", "vault-b", OTHER_OWNER),
        holding("p3", "vault-c"),
        holding("p4", "vault-d", OTHER_OWNER),
        holding("p5", "vault-e"),
        holding("p6", "vault-f", OTHER_OWNER),
      ],
      {
        commitment: "finalized",
        minimumSlotByPositionId: new Map([
          ["p1", 100],
          ["p2", 100],
          ["p3", 200],
          ["p4", 200],
        ]),
      }
    );

    const scoped = (minimumSlot: number, references: [string, string]) => ({
      holdings: [
        { owner: OWNER, providerReference: references[0] },
        { owner: OTHER_OWNER, providerReference: references[1] },
      ],
      minimumSlot,
      request: {
        method: "getMultipleAccounts",
        params: [[], { commitment: "finalized", minContextSlot: minimumSlot }],
      },
    });
    expect(reads).toHaveLength(3);
    expect(reads).toEqual(
      expect.arrayContaining([
        scoped(100, ["vault-a", "vault-b"]),
        scoped(200, ["vault-c", "vault-d"]),
        {
          holdings: [
            { owner: OWNER, providerReference: "vault-e" },
            { owner: OTHER_OWNER, providerReference: "vault-f" },
          ],
          minimumSlot: undefined,
          request: { method: "getMultipleAccounts", params: [[], {}] },
        },
      ])
    );
    expect(live.size).toBe(6);
  });

  it("attaches a batched snapshot only to the same owner, reference, cluster and mints", async () => {
    mocks.readVaultPositionsForOwners.mockResolvedValue({
      snapshots: [
        snapshot(OWNER, "vault-a"),
        snapshot(OTHER_OWNER, "vault-a", { shares: "999" }),
        snapshot(THIRD_OWNER, "vault-b"),
        snapshot(OTHER_OWNER, "vault-b", { cluster: "mainnet-beta" }),
        snapshot(OWNER, "vault-c", { tokenMint: SHARE }),
        snapshot(OTHER_OWNER, "vault-d", { shareMint: TOKEN }),
      ],
      failures: [],
    } satisfies EarnVaultOwnerPositionsRead);

    const live = await hydrate([
      holding("p1", "vault-a"),
      holding("p2", "vault-b", OTHER_OWNER),
      holding("p3", "vault-c"),
      holding("p4", "vault-d", OTHER_OWNER),
    ]);

    expect(live).toEqual(new Map([["p1", BATCHED]]));
  });

  it("keeps failed holdings unavailable, values the rest, and keeps every owner out of the warning", async () => {
    mocks.readVaultPositionsForOwners.mockResolvedValue({
      snapshots: [snapshot(OWNER, "vault-a")],
      failures: [
        {
          owner: OTHER_OWNER,
          providerReference: "vault-b",
          cause: new Error(`read failed for ${OTHER_OWNER} and ${OWNER}`),
        },
      ],
    } satisfies EarnVaultOwnerPositionsRead);

    const live = await hydrate([holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)], {
      sourceType: "address",
    });

    expect(live).toEqual(new Map([["p1", BATCHED]]));
    const warning = required(
      lines.find((line) => line.message === "vault position: live hydration partially unavailable")
    );
    expect(warning).toMatchObject({ ownerCount: 2, positionCount: 2 });
    expect(warning.causeChain).toContain("Error: read failed for [owner] and [owner]");
    expect(JSON.stringify(warning)).not.toContain(OWNER);
    expect(JSON.stringify(warning)).not.toContain(OTHER_OWNER);
  });

  it("values a holding the first endpoint left unread from the next one", async () => {
    vi.stubEnv("SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL", "https://primary.hydration.test");
    vi.stubEnv("SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL", "https://fallback.hydration.test");
    const rpc = createVaultRpcFailover(createVaultDeadline(), async () => undefined);
    mocks.readVaultPositionsForOwners.mockImplementation(
      (ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) =>
        rpc.run("Reading vault positions", async () => {
          const url = await rpc.resolve(ctx, "devnet");
          if (url === "https://fallback.hydration.test") return answerHoldings(input);
          return {
            snapshots: [snapshot(OWNER, "vault-a")],
            failures: [
              { owner: OTHER_OWNER, providerReference: "vault-b", cause: rpcHttpError(429) },
            ],
          };
        })
    );

    try {
      const live = await hydrate([holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)]);
      expect(Object.fromEntries(live)).toEqual({ p1: BATCHED, p2: BATCHED });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("confirms each empty batched holding with one single-owner read of only its empty references", async () => {
    mocks.readVaultPositionsForOwners.mockResolvedValue({
      snapshots: [
        snapshot(OWNER, "vault-a", EMPTY),
        snapshot(OWNER, "vault-b"),
        snapshot(OTHER_OWNER, "vault-c", EMPTY),
      ],
      failures: [],
    } satisfies EarnVaultOwnerPositionsRead);
    mocks.readVaultPositions.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) =>
        input.providerReferences.map((reference) =>
          snapshot(input.owner, reference, input.owner === OWNER ? VALUE : EMPTY)
        )
    );

    const live = await hydrate([
      holding("p1", "vault-a"),
      holding("p2", "vault-b"),
      holding("p3", "vault-c", OTHER_OWNER),
    ]);

    expect(mocks.readVaultPositions).toHaveBeenCalledTimes(2);
    expect(mocks.readVaultPositions).toHaveBeenCalledWith(expect.anything(), {
      owner: OWNER,
      providerReferences: ["vault-a"],
    });
    expect(mocks.readVaultPositions).toHaveBeenCalledWith(expect.anything(), {
      owner: OTHER_OWNER,
      providerReferences: ["vault-c"],
    });
    expect(live).toEqual(
      new Map<string, HydratedVaultPositionValue>([
        ["p1", VALUE],
        ["p2", BATCHED],
        ["p3", EMPTY],
      ])
    );
  });

  it("attaches an empty batched holding as zero without a single-owner read when the provider's batched read is complete", async () => {
    mocks.resolveClient.mockReturnValue({
      ...batchClient,
      ownerBatchCoverage: "complete",
    } satisfies Partial<EarnVaultOwnerBatchProvider>);
    mocks.readVaultPositionsForOwners.mockResolvedValue({
      snapshots: [snapshot(OWNER, "vault-a", EMPTY), snapshot(OTHER_OWNER, "vault-b")],
      failures: [],
    } satisfies EarnVaultOwnerPositionsRead);

    const live = await hydrate([holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)]);

    expect(mocks.readVaultPositions).not.toHaveBeenCalled();
    expect(live).toEqual(
      new Map([
        ["p1", { ...EMPTY, coverage: "complete" }],
        ["p2", { ...VALUE, coverage: "complete" }],
      ])
    );
  });

  it("confirms an empty batched holding at the batch's minimum slot and commitment, keeping the confirming read's slots", async () => {
    mocks.readVaultPositionsForOwners.mockImplementation(async () => {
      observeAccountsRead(300);
      return { snapshots: [snapshot(OWNER, "vault-a", EMPTY)], failures: [] };
    });
    const confirmedAt: Array<ReturnType<typeof observeAccountsRead>> = [];
    mocks.readVaultPositions.mockImplementation(
      async (_ctx: EarnRuntimeContext, input: EarnVaultPositionInput) => {
        confirmedAt.push(observeAccountsRead(310));
        return [snapshot(input.owner, "vault-a")];
      }
    );

    const live = await hydrate([holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)], {
      commitment: "finalized",
      minimumSlotByPositionId: new Map([
        ["p1", 200],
        ["p2", 200],
      ]),
    });

    expect(confirmedAt).toEqual([
      {
        minimumSlot: 200,
        request: {
          method: "getMultipleAccounts",
          params: [[], { commitment: "finalized", minContextSlot: 200 }],
        },
      },
    ]);
    expect(live).toEqual(new Map([["p1", { ...VALUE, slots: { oldest: 310, newest: 310 } }]]));
  });

  it("leaves a holding unavailable when its confirming read fails, and values the rest", async () => {
    mocks.readVaultPositionsForOwners.mockResolvedValue({
      snapshots: [snapshot(OWNER, "vault-a", EMPTY), snapshot(OTHER_OWNER, "vault-b")],
      failures: [],
    } satisfies EarnVaultOwnerPositionsRead);
    mocks.readVaultPositions.mockRejectedValue(new Error(`read failed for ${OWNER}`));

    const live = await hydrate([holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)], {
      sourceType: "address",
    });

    expect(live).toEqual(new Map([["p2", BATCHED]]));
    const warning = required(
      lines.find((line) => line.message === "vault position: live hydration unavailable")
    );
    expect(warning).toMatchObject({ positionCount: 1, error: "read failed for [owner]" });
    expect(JSON.stringify(warning)).not.toContain(OWNER);
  });

  it("attaches a batched zero unconfirmed, with the batched read's slots, only when every position of that holding skips confirmation", async () => {
    mocks.readVaultPositionsForOwners.mockImplementation(async () => {
      observeAccountsRead(300);
      return {
        snapshots: [snapshot(OWNER, "vault-a", EMPTY), snapshot(OTHER_OWNER, "vault-b", EMPTY)],
        failures: [],
      } satisfies EarnVaultOwnerPositionsRead;
    });

    const live = await hydrate(
      [
        holding("p1", "vault-a"),
        holding("p2", "vault-b", OTHER_OWNER),
        holding("p3", "vault-b", OTHER_OWNER),
      ],
      { skipEmptyConfirmationFor: new Set(["p1", "p2"]) }
    );

    expect(mocks.readVaultPositions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      owner: OTHER_OWNER,
      providerReferences: ["vault-b"],
    });
    expect(live).toEqual(
      new Map<string, HydratedVaultPositionValue>([
        ["p1", { ...BATCHED, ...EMPTY, slots: { oldest: 300, newest: 300 } }],
        ["p2", VALUE],
        ["p3", VALUE],
      ])
    );
  });

  it("shares one batched read between overlapping hydrations of the same holdings, never another set", async () => {
    const pending: Array<{ input: EarnVaultOwnerPositionsInput; release: () => void }> = [];
    mocks.readVaultPositionsForOwners.mockImplementation(
      (_ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) =>
        new Promise<EarnVaultOwnerPositionsRead>((resolve) => {
          pending.push({ input, release: () => resolve(answerHoldings(input)) });
        })
    );
    const positions = [holding("p1", "vault-a"), holding("p2", "vault-b", OTHER_OWNER)];
    const rowsReadAt = markVaultPositionRowsRead();

    const first = hydrate(positions, { rowsReadAt });
    const second = hydrate([...positions].reverse(), { rowsReadAt, sourceType: "address" });
    const wider = hydrate([...positions, holding("p3", "vault-c", OTHER_OWNER)], { rowsReadAt });
    expect(pending).toHaveLength(2);
    for (const read of pending) read.release();

    const expected = new Map([
      ["p1", BATCHED],
      ["p2", BATCHED],
    ]);
    await expect(first).resolves.toEqual(expected);
    await expect(second).resolves.toEqual(expected);
    await expect(wider).resolves.toEqual(new Map([...expected, ["p3", BATCHED]]));
  });
});

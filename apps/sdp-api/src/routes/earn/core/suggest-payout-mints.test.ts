import type { EarnCorePosition } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "@/routes/earn/context";

const mocks = vi.hoisted(() => ({
  configured: true,
  cluster: "mainnet-beta" as "mainnet-beta" | "devnet",
  instant: new Set(["kamino", "veda"]),
  queued: new Set(["veda"]),
  readByPosition: vi.fn(),
}));

vi.mock("@sdp/rpc/scope", () => ({
  currentClusterScope: () => ({ cluster: mocks.cluster, environment: "production" }),
}));
vi.mock("@/lib/feature-flags", () => ({ isEarnPayoutSwapConfigured: () => mocks.configured }));
vi.mock("@/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/db/repositories/operations.repository", () => ({
  createOperationsRepository: () => ({
    readDepositFundingMintsByPosition: mocks.readByPosition,
  }),
}));
vi.mock("@/services/earn/execution-registry", () => ({
  offersInstantDirectWithdrawal: (_env: unknown, provider: string) => mocks.instant.has(provider),
  resolveVaultQueuedWithdrawClient: (_env: unknown, provider: string) =>
    mocks.queued.has(provider) ? {} : null,
}));

const { attachPayoutSuggestions, suggestPayoutMints } = await import("./payout-suggestion");

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const c = { env: {} } as AppContext;

function holding(id: string, provider = "kamino", discovered = false) {
  return {
    row: {
      id,
      organization_id: "org",
      environment: "production" as const,
      provider,
      token_mint: USDC,
    },
    discovered,
  };
}

describe("suggestPayoutMints", () => {
  beforeEach(() => {
    mocks.configured = true;
    mocks.cluster = "mainnet-beta";
    mocks.readByPosition.mockReset();
  });

  it("reads every holding's deposit history in one query and suggests per holding", async () => {
    mocks.readByPosition.mockResolvedValue(
      new Map([
        ["swapped", [USDT, USDT]],
        ["mixed", [USDT, USDC]],
        ["long", Array.from({ length: 51 }, () => USDT)],
        ["direct", [USDC]],
      ])
    );
    const suggestions = await suggestPayoutMints(c, [
      holding("swapped"),
      holding("mixed"),
      holding("long"),
      holding("direct"),
    ]);
    expect(mocks.readByPosition).toHaveBeenCalledOnce();
    expect(mocks.readByPosition).toHaveBeenCalledWith({
      organizationId: "org",
      environment: "production",
      positionIds: ["swapped", "mixed", "long", "direct"],
      limitPerPosition: 51,
    });
    expect(Object.fromEntries(suggestions)).toEqual({
      swapped: USDT,
      mixed: null,
      long: null,
      direct: null,
    });
  });

  it("answers null without a read for a queue-capable strategy or a discovered holding", async () => {
    const suggestions = await suggestPayoutMints(c, [
      holding("queues", "veda"),
      holding("found", "kamino", true),
    ]);
    expect(mocks.readByPosition).not.toHaveBeenCalled();
    expect(Object.fromEntries(suggestions)).toEqual({ queues: null, found: null });
  });

  it("leaves out a strategy with no instant direct exit", async () => {
    const suggestions = await suggestPayoutMints(c, [holding("delayed", "ondo")]);
    expect(suggestions.has("delayed")).toBe(false);
  });

  it.each([
    { scenario: "payout swaps are off", configured: false, cluster: "mainnet-beta" as const },
    {
      scenario: "the cluster has no swap stablecoins",
      configured: true,
      cluster: "devnet" as const,
    },
  ])("leaves every holding out when $scenario", async ({ configured, cluster }) => {
    mocks.configured = configured;
    mocks.cluster = cluster;
    const suggestions = await suggestPayoutMints(c, [holding("swapped")]);
    expect(suggestions.size).toBe(0);
    expect(mocks.readByPosition).not.toHaveBeenCalled();
  });

  it("sets the field only where SDP answers, and reads nothing for a list read that didn't ask", async () => {
    mocks.readByPosition.mockResolvedValue(new Map([["swapped", [USDT]]]));
    const positions = [
      { id: "swapped" },
      { id: "queues" },
      { id: "delayed" },
    ] as unknown as EarnCorePosition[];
    const holdings = [holding("swapped"), holding("queues", "veda"), holding("delayed", "ondo")];
    await attachPayoutSuggestions(c, positions, holdings, false);
    expect(mocks.readByPosition).not.toHaveBeenCalled();
    expect(positions.every((position) => !("suggestedPayoutMint" in position))).toBe(true);

    await attachPayoutSuggestions(c, positions, holdings);
    expect(positions.map((position) => position.suggestedPayoutMint)).toEqual([
      USDT,
      null,
      undefined,
    ]);
    expect("suggestedPayoutMint" in (positions[2] ?? {})).toBe(false);
  });
});

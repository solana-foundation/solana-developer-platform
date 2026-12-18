import { runInClusterScope } from "@sdp/rpc/scope";
import type { EarnCorePosition } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { VedaVaultDirectClient } from "@sdp/veda/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import * as operationsRepository from "@/db/repositories/operations.repository";
import { EARN_POSITION_EXAMPLE } from "@/openapi/schemas/earn-examples";
import * as executionRegistry from "@/services/earn/execution-registry";
import { env as testEnv } from "@/test/helpers/env";
import { attachPayoutSuggestions, suggestPayoutMints } from "./payout-suggestion";

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const offered = { ...testEnv, EARN_PAYOUT_SWAP_ENABLED: "true", JUPITER_SWAP_API_KEY: "key" };
const INSTANT = new Set(["kamino", "veda"]);
const QUEUED = new Set(["veda"]);

/** Mainnet, where payout swaps run; sandbox reads devnet, which has no swap stablecoins. */
function onCluster<T>(environment: "production" | "sandbox", read: () => Promise<T>) {
  return runInClusterScope({ projectId: null, environment }, read);
}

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

function corePosition(id: string): EarnCorePosition {
  return { ...EARN_POSITION_EXAMPLE, id };
}

let readFunding: ReturnType<typeof spyOnCollaborators>;

/** The real repository and registry, with only the calls this read makes swapped. */
function spyOnCollaborators() {
  const repository = operationsRepository.createOperationsRepository(getDb(testEnv));
  vi.spyOn(operationsRepository, "createOperationsRepository").mockReturnValue(repository);
  vi.spyOn(executionRegistry, "offersInstantDirectWithdrawal").mockImplementation(
    (_env, provider) => INSTANT.has(provider)
  );
  // A queue-capable client that never reaches a provider: the suggestion only asks whether one
  // exists.
  const queued = new VedaVaultDirectClient(
    async () => {
      throw new Error("Unexpected provider RPC lookup");
    },
    async () => {
      throw new Error("Unexpected provider execution");
    }
  );
  vi.spyOn(executionRegistry, "resolveVaultQueuedWithdrawClient").mockImplementation(
    (_env, provider) => (QUEUED.has(provider) ? queued : null)
  );
  return vi.spyOn(repository, "readDepositFundingMintsByPosition");
}

describe("suggestPayoutMints", () => {
  beforeEach(() => {
    readFunding = spyOnCollaborators();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads every holding's deposit history in one query and suggests per holding", async () => {
    readFunding.mockResolvedValue(
      new Map([
        ["swapped", [USDT, USDT]],
        ["mixed", [USDT, USDC]],
        ["long", Array.from({ length: 51 }, () => USDT)],
        ["direct", [USDC]],
      ])
    );
    const suggestions = await onCluster("production", () =>
      suggestPayoutMints(offered, [
        holding("swapped"),
        holding("mixed"),
        holding("long"),
        holding("direct"),
      ])
    );
    expect(readFunding).toHaveBeenCalledExactlyOnceWith({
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

  it("refuses a read that omits a position it was asked about", async () => {
    readFunding.mockResolvedValue(new Map());
    await expect(
      onCluster("production", () => suggestPayoutMints(offered, [holding("swapped")]))
    ).rejects.toThrow(/omitted a position/);
  });

  it("answers null without a read for a queue-capable strategy or a discovered holding", async () => {
    const suggestions = await onCluster("production", () =>
      suggestPayoutMints(offered, [holding("queues", "veda"), holding("found", "kamino", true)])
    );
    expect(readFunding).not.toHaveBeenCalled();
    expect(Object.fromEntries(suggestions)).toEqual({ queues: null, found: null });
  });

  it("leaves out a strategy with no instant direct exit", async () => {
    const suggestions = await onCluster("production", () =>
      suggestPayoutMints(offered, [holding("delayed", "ondo")])
    );
    expect(suggestions.has("delayed")).toBe(false);
  });

  it.each([
    { scenario: "payout swaps are off", env: testEnv, environment: "production" as const },
    {
      scenario: "the cluster has no swap stablecoins",
      env: offered,
      environment: "sandbox" as const,
    },
  ])("leaves every holding out when $scenario", async ({ env, environment }) => {
    const suggestions = await onCluster(environment, () =>
      suggestPayoutMints(env, [holding("swapped")])
    );
    expect(suggestions.size).toBe(0);
    expect(readFunding).not.toHaveBeenCalled();
  });

  it("sets the field only where SDP answers, and reads nothing for a list read that didn't ask", async () => {
    readFunding.mockResolvedValue(new Map([["swapped", [USDT]]]));
    const positions = [corePosition("swapped"), corePosition("queues"), corePosition("delayed")];
    const holdings = [holding("swapped"), holding("queues", "veda"), holding("delayed", "ondo")];
    await onCluster("production", () =>
      attachPayoutSuggestions(offered, positions, holdings, false)
    );
    expect(readFunding).not.toHaveBeenCalled();
    expect(positions.every((position) => !("suggestedPayoutMint" in position))).toBe(true);

    await onCluster("production", () => attachPayoutSuggestions(offered, positions, holdings));
    expect(positions.map((position) => position.suggestedPayoutMint)).toEqual([
      USDT,
      null,
      undefined,
    ]);
    expect("suggestedPayoutMint" in (positions[2] ?? {})).toBe(false);
  });
});

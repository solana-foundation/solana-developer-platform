import { EARN_PROVIDER_CLIENTS } from "@sdp/earn";
import type { EarnCompositionProvider } from "@sdp/earn/types";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import type { EarnCompositionsRepository } from "@/db/repositories/earn-compositions.repository";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import {
  earnCompositionsRefreshCron,
  refreshProviderCompositions,
} from "./earn-compositions-refresh";

describe("Earn composition refresh", () => {
  it("runs globally every five minutes", () => {
    expect(earnCompositionsRefreshCron.schedule).toBe("*/5 * * * *");
    expect(earnCompositionsRefreshCron.scope).toBe("global");
  });

  it.each([
    {
      production: "true",
      sandbox: "true",
      expected: ["production-only", "sandbox-only", "shared"],
    },
    { production: "false", sandbox: "true", expected: ["sandbox-only", "shared"] },
    { production: "true", sandbox: "false", expected: ["production-only", "shared"] },
  ])(
    "reads each mainnet vault once with production=$production and sandbox=$sandbox",
    async ({ production, sandbox, expected }) => {
      await seedTestDatabase(env);
      await getDb(env).execute(
        `INSERT INTO earn_strategies
           (id, provider, provider_reference, name, source_kind, apy_type, liquidity_term,
            environment, host_cluster)
         SELECT environment || '-' || reference, 'kamino', reference, reference, 'defi', 'variable', 'instant',
                environment, 'mainnet-beta'
         FROM (VALUES ('production', 'shared'), ('sandbox', 'shared'),
                      ('production', 'production-only'), ('sandbox', 'sandbox-only'))
           AS fixtures(environment, reference)`
      );
      const read = vi
        .spyOn(EARN_PROVIDER_CLIENTS.kamino, "readStrategyComposition")
        .mockResolvedValue({
          asOf: "2026-01-01T00:00:00.000Z",
          allocations: [],
          unallocated: { pct: "100" },
        });
      try {
        await earnCompositionsRefreshCron.run({
          ...env,
          SDP_ALLOW_PRODUCTION_PROJECTS: production,
          SDP_ALLOW_SANDBOX_PROJECTS: sandbox,
        });
        expect(read.mock.calls.map(([reference]) => reference).sort()).toEqual(expected);
      } finally {
        read.mockRestore();
      }
    }
  );

  it("bounds concurrency, makes one read per claimed vault and retains failures without blocking other vaults", async () => {
    const claims = Array.from({ length: 14 }, (_, index) => ({
      provider_reference: `vault-${index}`,
      host_cluster: "mainnet-beta" as const,
      last_attempt_slot: 1,
    }));
    const repo: EarnCompositionsRepository = {
      claim: vi.fn(async () => claims),
      save: vi.fn(async () => {}),
      read: vi.fn(async () => new Map()),
    };
    let active = 0;
    let maximum = 0;
    const read = vi.fn(async (reference: string) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      if (reference === "vault-3") throw new Error("Provider unavailable");
      return { asOf: "2026-01-01T00:00:00.000Z", allocations: [], unallocated: { pct: "100" } };
    });
    const client: EarnCompositionProvider = {
      provider: "kamino",
      declaredSupport: { sourceKinds: ["defi"], depositTokens: ["USDC"] },
      listStrategies: async () => [],
      compositionClusters: ["mainnet-beta"],
      readStrategyComposition: read,
    };
    await refreshProviderCompositions(repo, client, ["sandbox"]);
    expect(repo.claim).toHaveBeenCalledWith("kamino", ["sandbox"], ["mainnet-beta"]);
    expect(read).toHaveBeenCalledTimes(14);
    expect(maximum).toBe(6);
    expect(repo.save).toHaveBeenCalledTimes(13);
    expect(
      vi.mocked(repo.save).mock.calls.some(([, claim]) => claim.provider_reference === "vault-3")
    ).toBe(false);
    expect(vi.mocked(repo.save).mock.calls[0]?.[2]).toMatchObject({
      asOf: "2026-01-01T00:00:00.000Z",
      fetchedAt: expect.any(String),
    });
  });
});

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { PLUME_CHAIN_ID, PLUME_VAULTS } from "@sdp/types/plume-programs";
import { PlumeEarnClient } from "./client";

/**
 * The live nOPAL listing shape (2026-11-02): a legacy V1 composer — the redeem
 * path — carries NO `chainId` and NO `cctpDepositEnabled`, and `targetApy` is
 * null when the vault has none. A schema that required V2 fields on every
 * entry rejected this body, so strategy sync failed against production.
 */
function vaultInfoBody(
  vault: (typeof PLUME_VAULTS)[number],
  overrides: { tvl?: number | null; targetApy?: number } = {}
) {
  return {
    slug: vault.slug,
    name: vault.name,
    decimals: vault.plumeShareDecimals,
    solana: {
      mintAddress: vault.shareMint,
      oftStoreAddress: vault.oftStore,
      decimals: vault.shareDecimals,
    },
    nestComposers: [
      { composerAddress: vault.redemptionComposer, complianceVersion: "v1" },
      {
        composerAddress: vault.mintComposer,
        chainId: PLUME_CHAIN_ID,
        complianceVersion: "v2",
        cctpDepositEnabled: true,
      },
    ],
    targetApy: overrides.targetApy ?? null,
    tvl: overrides.tvl === undefined ? 1234.5 : overrides.tvl,
  };
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

const [nOpal, nBnd] = PLUME_VAULTS;
const client = new PlumeEarnClient();
const ctx = { env: {}, environment: "production" } as Parameters<
  PlumeEarnClient["listStrategies"]
>[0];

function mockVaultInfo(...bodies: ReturnType<typeof vaultInfoBody>[]) {
  mock.method(globalThis, "fetch", async (input: string) => {
    const body = bodies.find(({ slug }) => new URL(input).pathname === `/v1/vaults/${slug}`);
    assert.ok(body, `Unexpected Plume request: ${input}`);
    return jsonResponse(200, { data: body });
  });
}

afterEach(() => {
  mock.restoreAll();
});

describe("Plume strategy sync", () => {
  it("parses the live listing: legacy V1 composers and nullable metadata", async () => {
    mockVaultInfo(vaultInfoBody(nOpal), vaultInfoBody(nBnd, { tvl: 10_101.35, targetApy: 0.042 }));

    const snapshots = await client.listStrategies(ctx);
    assert.deepEqual(
      snapshots.map(({ providerReference, name, riskMetadata, currentApy }) => ({
        providerReference,
        name,
        tvlUsd: riskMetadata?.tvlUsd,
        currentApy,
      })),
      [
        {
          providerReference: nOpal.shareMint,
          name: nOpal.name,
          tvlUsd: 1234.5,
          currentApy: undefined,
        },
        {
          providerReference: nBnd.shareMint,
          name: nBnd.name,
          tvlUsd: 10_101.35,
          currentApy: undefined,
        },
      ]
    );
  });
  it("omits a null TVL instead of stringifying it", async () => {
    mockVaultInfo(vaultInfoBody(nOpal, { tvl: null }), vaultInfoBody(nBnd));

    const snapshots = await client.listStrategies(ctx);
    assert.equal("tvlUsd" in (snapshots[0].riskMetadata ?? {}), false);
  });
  it("refuses a V2 composer whose chain metadata is missing", async () => {
    const body = vaultInfoBody(nOpal);
    (body.nestComposers[1] as Record<string, unknown>).chainId = undefined;
    mockVaultInfo(body, vaultInfoBody(nBnd));

    await assert.rejects(client.listStrategies(ctx), /differs from its approved deployment/);
  });
  it("refuses nBND data reporting another vault's Solana mint", async () => {
    const body = vaultInfoBody(nBnd);
    body.solana.mintAddress = nOpal.shareMint;
    mockVaultInfo(vaultInfoBody(nOpal), body);

    await assert.rejects(client.listStrategies(ctx), /differs from its approved deployment/);
  });
});

import {
  type EarnVaultComposition,
  earnLiquidityScheduleSchema,
  earnVaultCompositionSchema,
} from "@sdp/types/earn-composition";
import { PLUME_CHAIN_ID, PLUME_VAULTS } from "@sdp/types/plume-programs";
import { z } from "zod";
import { internalError } from "#/errors";
import { plumeRawRequest, plumeRequest, plumeVaultInfoSchema } from "./api";

const valueSchema = z.number().finite().nonnegative();
const positionSchema = z.object({
  position: z.object({ value: valueSchema }),
  pendingTransactions: z.array(z.object({ value: valueSchema })),
});
const positionsSchema = z.object({
  vaultAddress: z.string().min(1),
  positions: z.object({
    liquidAssets: z.array(positionSchema),
    offChainValue: valueSchema.optional(),
    yieldAssets: z.array(z.object({ slug: z.string().min(1), tokens: z.array(positionSchema) })),
  }),
  // A partial upstream read must not silently renormalize the remaining assets to 100%.
  errors: z.array(z.object({})).max(0).optional(),
});
const infoSchema = plumeVaultInfoSchema.extend({
  vaultAddress: z.string().min(1),
  targetComposition: z.array(z.object({ slug: z.string().min(1), name: z.string().min(1) })),
  nestVaults: z.array(
    z.object({
      asset: z.string(),
      default: z.boolean(),
      nestVaultAddress: z.string().min(1),
      chainAssets: z.array(
        z.object({ chainId: z.number().int(), assetAddress: z.string().min(1) })
      ),
    })
  ),
});
const windowsSchema = z.object({
  chainId: z.literal(PLUME_CHAIN_ID),
  redemptionAsset: z.string(),
  windows: z.array(
    z.object({
      nestVaultAddress: z.string(),
      isDefault: z.boolean(),
      fulfillmentTimeHours: valueSchema,
    })
  ),
});

function positionValue(position: z.infer<typeof positionSchema>): number {
  // Plume reports unsettled deposits/withdrawals separately from held tokens.
  return (
    position.position.value +
    position.pendingTransactions.reduce((sum, pending) => sum + pending.value, 0)
  );
}

/** Four public HTTP reads per admitted vault per five-minute cache slot; zero RPC.
 * No catalogue/page-view reads are added. Failed reads retain the prior cached snapshot.
 * Source: https://app.plume.org/docs/developers/api/reference/vaults/slug/positions/get
 */
export async function readPlumeComposition(
  providerReference: string
): Promise<EarnVaultComposition> {
  const vault = PLUME_VAULTS.find((entry) => entry.shareMint === providerReference);
  if (!vault) throw internalError("Plume composition requires an approved vault");
  const path = `/vaults/${encodeURIComponent(vault.slug)}`;
  const asOf = new Date().toISOString();
  const [info, positions, liquiditySchedule] = await Promise.all([
    plumeRequest(path, infoSchema),
    plumeRequest(`${path}/positions`, positionsSchema),
    plumeRawRequest(`${path}/liquidity-schedule`, earnLiquidityScheduleSchema),
  ]);
  if (
    info.slug !== vault.slug ||
    info.solana.mintAddress !== vault.shareMint ||
    info.solana.oftStoreAddress !== vault.oftStore ||
    info.vaultAddress.toLowerCase() !== positions.vaultAddress.toLowerCase()
  ) {
    throw internalError("Plume composition differs from its approved deployment");
  }
  const defaultVaults = info.nestVaults.filter((entry) => entry.asset === "USDC" && entry.default);
  const defaultVault = defaultVaults[0];
  const redemptionAsset = defaultVault?.chainAssets.find(
    (entry) => entry.chainId === PLUME_CHAIN_ID
  )?.assetAddress;
  if (defaultVaults.length !== 1 || !defaultVault || !redemptionAsset) {
    throw internalError("Plume default redemption window is unavailable");
  }
  const windows = await plumeRequest(
    `${path}/redemption-windows?chainId=${PLUME_CHAIN_ID}&redemptionAsset=${encodeURIComponent(redemptionAsset)}`,
    windowsSchema
  );
  const defaults = windows.windows.filter((entry) => entry.isDefault);
  const window = defaults[0];
  if (
    windows.redemptionAsset.toLowerCase() !== redemptionAsset.toLowerCase() ||
    defaults.length !== 1 ||
    !window ||
    window.nestVaultAddress.toLowerCase() !== defaultVault.nestVaultAddress.toLowerCase()
  ) {
    throw internalError("Plume returned a different redemption window");
  }
  for (let index = 1; index < liquiditySchedule.length; index += 1) {
    const prior = liquiditySchedule[index - 1];
    const tier = liquiditySchedule[index];
    if (tier.date < prior.date || tier.liquidityUsd < prior.liquidityUsd) {
      throw internalError("Plume returned an invalid cumulative liquidity schedule");
    }
  }
  const names = new Map(info.targetComposition.map((asset) => [asset.slug, asset.name]));
  const holdings = positions.positions.yieldAssets.map((asset) => ({
    reserve: asset.slug,
    marketName: names.get(asset.slug) ?? asset.slug,
    value: asset.tokens.reduce((sum, token) => sum + positionValue(token), 0),
  }));
  if (positions.positions.offChainValue)
    holdings.push({
      reserve: "off-chain",
      marketName: "Off-chain assets",
      value: positions.positions.offChainValue,
    });
  const liquid = positions.positions.liquidAssets.reduce(
    (sum, asset) => sum + positionValue(asset),
    0
  );
  const total = liquid + holdings.reduce((sum, asset) => sum + asset.value, 0);
  return earnVaultCompositionSchema.parse({
    asOf,
    allocations: holdings
      .filter((asset) => asset.value > 0)
      .sort((a, b) => b.value - a.value)
      .map((asset) => ({
        reserve: asset.reserve,
        marketName: asset.marketName,
        actualPct: String((asset.value / total) * 100),
      })),
    unallocated: { pct: total === 0 ? "0" : String((liquid / total) * 100) },
    liquiditySchedule,
    withdrawalMinimumHours: window.fulfillmentTimeHours,
  });
}

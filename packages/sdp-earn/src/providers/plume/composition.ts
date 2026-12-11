import {
  compareDecimalAmounts,
  decimalStringFromNumber,
  divideDecimalAmounts,
  multiplyDecimalAmounts,
  sumDecimalAmounts,
} from "@sdp/payments/decimal";
import {
  EARN_COMPOSITION_OFF_CHAIN_RESERVE,
  type EarnVaultComposition,
  earnLiquidityScheduleSchema,
  earnVaultCompositionSchema,
} from "@sdp/types/earn-composition";
import { PLUME_CHAIN_ID, PLUME_VAULTS } from "@sdp/types/plume-programs";
import { z } from "zod";
import { internalError } from "#/errors";
import { plumeRawRequest, plumeRequest, plumeVaultInfoSchema } from "./api";

const valueSchema = z.number().finite().nonnegative();
const liquidPositionSchema = z.object({
  position: z.object({ value: valueSchema }),
  pendingTransactions: z.array(z.object({ value: valueSchema })),
});
// Yield-asset pending transactions are typed upstream (the Nest API reports
// "PendingDeposit" or "PendingWithdrawal"); liquid-asset ones are not.
const yieldPositionSchema = z.object({
  position: z.object({ value: valueSchema }),
  pendingTransactions: z.array(
    z.object({ type: z.enum(["PendingDeposit", "PendingWithdrawal"]), value: valueSchema })
  ),
});
const positionsSchema = z.object({
  vaultAddress: z.string().min(1),
  positions: z.object({
    liquidAssets: z.array(liquidPositionSchema),
    offChainValue: valueSchema.optional(),
    yieldAssets: z.array(
      z.object({ slug: z.string().min(1), tokens: z.array(yieldPositionSchema) })
    ),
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

/** The liquid position's USD value: held tokens plus unsettled transactions, in decimal space. */
function liquidPositionValue(position: z.infer<typeof liquidPositionSchema>): string {
  // Liquid-asset pending transactions carry no type upstream; the reported
  // movement is counted toward the position.
  return sumDecimalAmounts([
    decimalStringFromNumber(position.position.value),
    ...position.pendingTransactions.map((pending) => decimalStringFromNumber(pending.value)),
  ]);
}

/** The yield position's USD value: held tokens plus unsettled deposits, in decimal space.
 * Pending withdrawals are excluded: a queued redemption stays in `position.value`
 * until it is fulfilled, so adding its value again would overstate the holding. */
function yieldPositionValue(position: z.infer<typeof yieldPositionSchema>): string {
  return sumDecimalAmounts([
    decimalStringFromNumber(position.position.value),
    ...position.pendingTransactions
      .filter((pending) => pending.type === "PendingDeposit")
      .map((pending) => decimalStringFromNumber(pending.value)),
  ]);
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
  // Only Plume-chain vaults redeem through the window read below. The vault can
  // list a default USDC vault per chain group (one on Monad and Avalanche since
  // 2026-12-11), so uniqueness is checked among Plume-chain entries alone.
  const plumeAsset = (entry: (typeof info.nestVaults)[number]) =>
    entry.chainAssets.find((asset) => asset.chainId === PLUME_CHAIN_ID)?.assetAddress;
  const defaultVaults = info.nestVaults.filter(
    (entry) => entry.asset === "USDC" && entry.default && plumeAsset(entry) !== undefined
  );
  const defaultVault = defaultVaults[0];
  const redemptionAsset = defaultVault && plumeAsset(defaultVault);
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
  const holdings = positions.positions.yieldAssets.map((asset) => {
    const name = names.get(asset.slug);
    // A holding the vault no longer publishes a target name for is a body the
    // schema cannot vouch for: fail the read so the cache keeps its last
    // complete observation instead of presenting a bare provider slug.
    if (name === undefined) throw internalError("Plume reported an unknown holding");
    return {
      reserve: asset.slug,
      marketName: name,
      value: sumDecimalAmounts(asset.tokens.map(yieldPositionValue)),
    };
  });
  if (positions.positions.offChainValue)
    holdings.push({
      reserve: EARN_COMPOSITION_OFF_CHAIN_RESERVE,
      // Not a name the provider publishes: the dashboard labels this reserve.
      marketName: EARN_COMPOSITION_OFF_CHAIN_RESERVE,
      value: decimalStringFromNumber(positions.positions.offChainValue),
    });
  const liquid = sumDecimalAmounts(positions.positions.liquidAssets.map(liquidPositionValue));
  const total = sumDecimalAmounts([liquid, ...holdings.map((asset) => asset.value)]);
  // Shares of the whole vault: the ratio times 100, kept in decimal space so no
  // float artifact reaches the published percentages.
  const shareOfVault = (value: string): string =>
    multiplyDecimalAmounts(divideDecimalAmounts(value, total), "100");
  return earnVaultCompositionSchema.parse({
    asOf,
    allocations: holdings
      .filter((asset) => asset.value !== "0")
      .sort((left, right) => compareDecimalAmounts(right.value, left.value))
      .map((asset) => ({
        reserve: asset.reserve,
        marketName: asset.marketName,
        actualPct: shareOfVault(asset.value),
      })),
    unallocated: { pct: total === "0" ? "0" : shareOfVault(liquid) },
    liquiditySchedule,
    withdrawalMinimumHours: window.fulfillmentTimeHours,
  });
}

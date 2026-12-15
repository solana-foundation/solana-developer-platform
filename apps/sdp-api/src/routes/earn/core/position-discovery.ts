import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnPositionSource } from "@sdp/types/earn-core";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import { normalizeStoredTimestamp } from "@sdp/types/timestamps";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import type { CustomerRoute } from "@/db/repositories/earn-customer-routes.repository";
import type {
  EarnPositionRow,
  EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import { serviceUnavailable } from "@/lib/errors";
import { encodeDiscoveredEarnPositionLocator } from "./discovered-position";

/**
 * In-memory candidates for live reads, never database claims. The caller emits
 * a candidate only after its owner, instrument and nonzero balance are verified.
 */
interface DiscoveredPositionScope {
  source: EarnPositionSource;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
}

/** Exit projection ignores browsing and deposit-admission policy. */
export function discoveredEarnPositionRow(
  strategy: EarnStrategyRow,
  input: DiscoveredPositionScope
): EarnReadablePositionRow | null {
  const tokenMint = strategy.deposit_mints[0];
  if (!tokenMint || !strategy.share_mint) return null;
  return {
    id: encodeDiscoveredEarnPositionLocator({ strategyId: strategy.id, source: input.source }),
    strategy_id: strategy.id,
    cost_basis_known: false,
    organization_id: input.organizationId,
    project_id: input.projectId,
    environment: input.environment,
    provider: strategy.provider,
    kind: "vault_direct",
    custody_wallet_id: "walletId" in input.source ? input.source.walletId : null,
    owner_address: "ownerAddress" in input.source ? input.source.ownerAddress : null,
    vault_address: strategy.provider_reference,
    strategy_reference: strategy.provider_reference,
    share_mint: strategy.share_mint,
    token_mint: tokenMint,
    label: strategy.name,
    display_label: strategy.display_name,
    created_by: null,
    created_at: normalizeStoredTimestamp(strategy.created_at),
    updated_at: strategy.updated_at,
    activated_at: null,
    closed_at: null,
    share_ata_rent_funder: null,
  };
}

function instrumentKey(
  row: Pick<EarnPositionRow, "provider" | "vault_address" | "token_mint" | "share_mint">
) {
  return JSON.stringify([row.provider, row.vault_address, row.token_mint, row.share_mint]);
}

/** A catalogue update must never redirect a previously prepared route. */
export function customerPositionRows(
  routes: readonly CustomerRoute[],
  strategies: readonly EarnStrategyRow[],
  scope: Omit<DiscoveredPositionScope, "source">,
  tracked: readonly EarnPositionRow[]
): EarnReadablePositionRow[] {
  if (!routes.length) return [];
  const catalogue = new Map(strategies.map((strategy) => [strategy.id, strategy]));
  const known = new Set(tracked.map((row) => row.owner_address + instrumentKey(row)));
  return routes.flatMap((route) => {
    const key = instrumentKey(route);
    if (known.has(route.owner_address + key)) return [];
    const strategy = catalogue.get(route.strategy_id);
    const row =
      strategy &&
      discoveredEarnPositionRow(strategy, {
        ...scope,
        source: { ownerAddress: route.owner_address },
      });
    if (!row || instrumentKey(row) !== key)
      throw serviceUnavailable("Cannot verify a watched Earn strategy");
    return [row];
  });
}

/** Candidates are verified live before any untracked holding is emitted. */
export function buildDiscoveredEarnPositionRows(
  strategies: readonly EarnStrategyRow[],
  input: DiscoveredPositionScope,
  knownRows: readonly EarnPositionRow[]
): EarnReadablePositionRow[] {
  const known = new Set(knownRows.map(instrumentKey));
  return strategies.flatMap((strategy) => {
    if (!isEarnProviderOnShelf(strategy.provider)) return [];
    const candidate = discoveredEarnPositionRow(strategy, input);
    if (candidate === null || known.has(instrumentKey(candidate))) return [];
    return [candidate];
  });
}

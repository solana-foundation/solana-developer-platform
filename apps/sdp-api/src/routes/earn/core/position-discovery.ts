import { createHash } from "node:crypto";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnPositionSource } from "@sdp/types/earn-core";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import { normalizeStoredTimestamp } from "@sdp/types/timestamps";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import type { ActiveCustomerRoute } from "@/db/repositories/earn-customer-routes.repository";
import type {
  EarnPositionRow,
  EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import type { EarnPositionHolding } from "@/routes/earn/position-summary";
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
  input: DiscoveredPositionScope,
  watch?: { id: string; tokenMint: string }
): EarnReadablePositionRow | null {
  const tokenMint = watch?.tokenMint ?? strategy.deposit_mints[0];
  if (!tokenMint || !strategy.share_mint || (watch && !strategy.deposit_mints.includes(tokenMint)))
    return null;
  return {
    id:
      watch?.id ??
      encodeDiscoveredEarnPositionLocator({ strategyId: strategy.id, source: input.source }),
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
  routes: readonly ActiveCustomerRoute[],
  strategies: readonly EarnStrategyRow[],
  scope: Omit<DiscoveredPositionScope, "source">,
  tracked: readonly EarnPositionRow[]
) {
  const rows: EarnReadablePositionRow[] = [];
  const unavailable: EarnPositionHolding[] = [];
  if (!routes.length) return { rows, unavailable };
  const catalogue = new Map(strategies.map((strategy) => [strategy.id, strategy]));
  const known = new Set(tracked.map((row) => row.owner_address + instrumentKey(row)));
  for (const route of routes) {
    const key = instrumentKey(route);
    const identity = route.owner_address + key;
    if (known.has(identity)) continue;
    // A discovery locator selects the first mint. Summary IDs must distinguish
    // different instruments for the same owner and strategy after a sync.
    const id = `earn_customer_${createHash("sha256").update(identity).digest("base64url")}`;
    const strategy = catalogue.get(route.strategy_id);
    const row =
      strategy &&
      discoveredEarnPositionRow(
        strategy,
        { ...scope, source: { ownerAddress: route.owner_address } },
        { id, tokenMint: route.token_mint }
      );
    if (row && instrumentKey(row) === key) {
      rows.push(row);
      continue;
    }
    // Keep the original instrument in the totals without requesting a balance
    // for a different vault or silently treating an unknown balance as zero.
    unavailable.push({
      id,
      provider: route.provider,
      providerReference: route.vault_address,
      label: route.vault_address,
      ownerAddress: route.owner_address,
      tokenMint: route.token_mint,
      shareMint: route.share_mint,
      shareAtaRentFunder: null,
      costBasisKnown: false,
      createdAt: route.prepared_at,
      updatedAt: route.prepared_at,
      closedAt: null,
    });
  }
  return { rows, unavailable };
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

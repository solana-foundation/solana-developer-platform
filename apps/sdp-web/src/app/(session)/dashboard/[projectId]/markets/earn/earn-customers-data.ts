import { isDecimalString } from "@sdp/solana/amount";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { sumDecimalStrings } from "./earn-decimal";
import { earnStrategyReferenceKey } from "./earn-strategy";
import { earnVaultHoldingValue } from "./earn-vault-holding";

export interface CustomerWalletRow {
  address: string;
  strategyCount: number;
  positionCount: number | undefined;
  value: string | undefined;
}

export interface CustomerStrategyRow {
  id: string;
  name: string;
  tokenMint: string | undefined;
  positionCount: number;
  walletCount: number;
  value: string | undefined;
  wallets: readonly CustomerWalletRow[];
  hasIncompleteWallets: boolean;
}

function isUsdStable(tokenMint: string): boolean {
  return WELL_KNOWN_TOKEN_BY_MINT.get(tokenMint)?.isUsdStable === true;
}

function sumKnownValues(values: readonly (string | undefined)[]): string | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === values.length ? sumDecimalStrings(known) : undefined;
}

function usdValue(tokenMint: string, value: string | undefined): string | undefined {
  return isUsdStable(tokenMint) && value !== undefined && isDecimalString(value)
    ? value
    : undefined;
}

/** A missing token value withholds the whole dollar total at its scope. */
function totalUsd(totals: EarnCorePositionSummary["totalsByToken"], positionCount: number) {
  let countedPositions = 0;
  const values = totals.map((total) => {
    countedPositions += total.positionCount;
    if (total.unavailablePositionCount > 0) return undefined;
    return usdValue(total.tokenMint, total.tokenValue);
  });
  return countedPositions === positionCount ? sumKnownValues(values) : undefined;
}

function strategyWallets(strategy: EarnCorePositionSummary["totalsByStrategy"][number]) {
  const complete = strategy.positions?.length === strategy.positionCount;
  const valuesByAddress = new Map<string, (string | undefined)[]>();
  for (const address of strategy.ownerAddresses ?? []) valuesByAddress.set(address, []);
  for (const position of strategy.positions ?? []) {
    const value = usdValue(position.tokenMint, earnVaultHoldingValue(position));
    const values = valuesByAddress.get(position.ownerAddress);
    if (values) values.push(value);
    else valuesByAddress.set(position.ownerAddress, [value]);
  }

  return Array.from(
    valuesByAddress,
    ([address, values]): CustomerWalletRow => ({
      address,
      strategyCount: 1,
      positionCount: complete ? values.length : undefined,
      value: complete && values.length > 0 ? sumKnownValues(values) : undefined,
    })
  );
}

function countWalletPositions(wallets: readonly CustomerWalletRow[]): number | undefined {
  let count = 0;
  for (const wallet of wallets) {
    if (wallet.positionCount === undefined) return undefined;
    count += wallet.positionCount;
  }
  return count;
}

function combineWallets([address, scopes]: [string, CustomerWalletRow[]]): CustomerWalletRow {
  const [first] = scopes;
  if (scopes.length === 1 && first) return first;
  return {
    address,
    strategyCount: scopes.length,
    positionCount: countWalletPositions(scopes),
    value: sumKnownValues(scopes.map((wallet) => wallet.value)),
  };
}

function byAddress(left: CustomerWalletRow, right: CustomerWalletRow): number {
  return left.address.localeCompare(right.address);
}

/** Build both wallet views from the same snapshot. A wallet counts once across strategies. */
export function buildCustomersPortfolio(summary: EarnCorePositionSummary) {
  const allWallets = new Map<string, CustomerWalletRow[]>();
  const strategies = summary.totalsByStrategy.map((strategy): CustomerStrategyRow => {
    const wallets = strategyWallets(strategy);
    for (const wallet of wallets) {
      const scopes = allWallets.get(wallet.address);
      if (scopes) scopes.push(wallet);
      else allWallets.set(wallet.address, [wallet]);
    }
    return {
      id: earnStrategyReferenceKey(strategy.provider, strategy.providerReference),
      name: strategy.label,
      tokenMint: strategy.totalsByToken[0]?.tokenMint,
      positionCount: strategy.positionCount,
      walletCount: strategy.walletCount,
      value: totalUsd(strategy.totalsByToken, strategy.positionCount),
      wallets: wallets.sort(byAddress),
      hasIncompleteWallets:
        wallets.length !== strategy.walletCount ||
        countWalletPositions(wallets) !== strategy.positionCount,
    };
  });
  return {
    strategies,
    wallets: Array.from(allWallets, combineWallets).sort(byAddress),
    hasIncompleteWallets:
      allWallets.size !== summary.walletCount || strategies.some((row) => row.hasIncompleteWallets),
    heldValue:
      summary.unavailablePositionCount > 0
        ? undefined
        : totalUsd(summary.totalsByToken, summary.positionCount),
    hasNonDollarAssets: summary.totalsByToken.some((total) => !isUsdStable(total.tokenMint)),
  };
}

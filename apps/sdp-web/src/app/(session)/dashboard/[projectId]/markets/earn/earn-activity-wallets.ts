import type { OperationSource } from "@sdp/types/operations";
import type { ActivityScope, ActivityWallet } from "@sdp/types/unified-transactions";
import type { FilterMenuSearchOption } from "@sdp/ui/filter-menu";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import type { IdentityTarget } from "@/components/dashboard-identity";
import { shortenMarketAddress } from "./earn-format";
import { type EarnFundingWallet, walletDisplayName } from "./earn-funding-wallets";

/** The customer wallets rows have named, by address, each with its external ID once read. */
export type EarnActivityOwners = ReadonlyMap<string, string | undefined>;

/**
 * Adds the customer wallets these rows name to the ones known, so a filter that lists fewer rows
 * never offers fewer wallets, each with the external ID its newest row carries. A customer can be
 * given that ID after a row first listed it by address. The ID is permanent, so a row without one
 * was read without it and never takes it away.
 *
 * @param known - The wallets rows have named so far.
 * @param rows - Activity's rows, newest first: `walletTarget` says whose wallet each moved.
 * @returns The wallets known now, `known` itself when the rows change none.
 */
export function rememberActivityOwners(
  known: EarnActivityOwners,
  rows: readonly {
    operation: { activityWallet?: ActivityWallet };
    walletTarget?: IdentityTarget;
  }[]
): EarnActivityOwners {
  const next = new Map(known);
  for (const { operation, walletTarget } of rows.toReversed()) {
    if (walletTarget?.kind !== "customer") continue;
    const { address } = walletTarget;
    next.set(address, operation.activityWallet?.externalId ?? next.get(address));
  }
  const isChanged =
    next.size > known.size || [...next].some(([address, id]) => known.get(address) !== id);
  return isChanged ? next : known;
}

/** One wallet as the Filter lists it: its name, its short address beside it, all of it searched. */
function walletOption(value: string, name: string, address: string): FilterMenuSearchOption {
  const short = shortenMarketAddress(address);
  return { value, label: name, detail: name === short ? undefined : short, keywords: address };
}

/** A wallet's value in the Filter: a custody wallet's SDP id, or a customer wallet's address. */
export function earnActivityWalletValue(wallet: OperationSource): string {
  return "walletId" in wallet ? wallet.walletId : wallet.ownerAddress;
}

/**
 * The wallet a Filter value names. An address is always a customer's: one address can be a custody
 * wallet's too, and that wallet goes by its id.
 */
export function earnActivityWallet(value: string): OperationSource {
  return BASE58_ADDRESS_PATTERN.test(value) ? { ownerAddress: value } : { walletId: value };
}

/**
 * The wallets Activity's Filter offers in a scope, by name: the project's custody wallets, then
 * the customer wallets its rows have named. No read lists every customer wallet, so any other is
 * found by pasting its address (`pastedActivityWallet`), and stays listed while it is the pick.
 *
 * @param input.scope - Whose movements Activity lists; the API filters each by its own wallets.
 * @param input.wallets - The custody wallets.
 * @param input.owners - The customer wallets rows have named.
 * @param input.picked - The value of the wallet filtered by, if any (`earnActivityWalletValue`).
 * @param input.locale - Orders the names.
 * @returns The options.
 */
export function earnActivityWalletOptions({
  scope,
  wallets,
  owners,
  picked,
  locale,
}: {
  scope: ActivityScope;
  wallets: readonly EarnFundingWallet[] | undefined;
  owners: EarnActivityOwners;
  picked: string | undefined;
  locale: string;
}): FilterMenuSearchOption[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const byName = (left: FilterMenuSearchOption, right: FilterMenuSearchOption) =>
    collator.compare(left.label, right.label);
  const custody =
    scope === "customers"
      ? []
      : (wallets ?? []).map((wallet) => {
          const name = walletDisplayName(wallet, shortenMarketAddress(wallet.publicKey));
          return walletOption(wallet.id, name, wallet.publicKey);
        });
  if (scope === "organization") return custody.sort(byName);
  const customers = new Map(owners);
  if (picked !== undefined && "ownerAddress" in earnActivityWallet(picked)) {
    customers.set(picked, owners.get(picked));
  }
  return [
    ...custody.sort(byName),
    ...[...customers]
      .map(([address, id]) => walletOption(address, id ?? shortenMarketAddress(address), address))
      .sort(byName),
  ];
}

/**
 * The option a pasted address makes: a customer wallet no row has named yet. In All a custody
 * wallet's own address makes none, since the list finds that wallet by it, so an address waits
 * there until those wallets are read.
 *
 * @param text - What was typed or pasted, trimmed.
 * @param scope - Organization lists no customer wallet, so there an address makes none.
 * @param wallets - The custody wallets, undefined until read.
 * @returns The option, or null.
 */
export function pastedActivityWallet(
  text: string,
  scope: ActivityScope,
  wallets: readonly EarnFundingWallet[] | undefined
): FilterMenuSearchOption | null {
  if (scope === "organization" || !BASE58_ADDRESS_PATTERN.test(text)) return null;
  const isCustodyOrUnread = !wallets || wallets.some(({ publicKey }) => publicKey === text);
  if (scope === "all" && isCustodyOrUnread) return null;
  return walletOption(text, shortenMarketAddress(text), text);
}

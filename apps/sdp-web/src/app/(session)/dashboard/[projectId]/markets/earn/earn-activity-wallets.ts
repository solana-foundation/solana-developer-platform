import { type OperationSource, operationSourceSchema } from "@sdp/types/operations";
import type { ActivityScope } from "@sdp/types/unified-transactions";
import type { FilterMenuSearchOption } from "@sdp/ui/filter-menu";
import { z } from "zod";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import { shortenMarketAddress } from "./earn-format";
import { type EarnFundingWallet, walletDisplayName } from "./earn-funding-wallets";

/** What Activity's rows call each customer wallet, by its address. */
export type EarnActivityOwners = ReadonlyMap<string, string>;

/**
 * Adds the customer wallets these rows name to the ones known, so a filter that lists fewer rows
 * never offers fewer wallets, and calls each by the ID its newest row carries. A customer can be
 * given its ID after a row first listed it by address. That ID is permanent, so a row showing only
 * the address was read without it and never takes it away.
 *
 * @param known - The wallets rows have named so far.
 * @param rows - Activity's rows, newest first: `owner` is a customer wallet's address, `wallet`
 *   what it is called.
 * @returns The wallets known now, `known` itself when the rows change none.
 */
export function rememberActivityOwners(
  known: EarnActivityOwners,
  rows: readonly { owner?: string; wallet: string }[]
): EarnActivityOwners {
  const next = new Map(known);
  for (const { owner, wallet } of rows.toReversed()) {
    if (owner === undefined) continue;
    const hasId = wallet !== shortenMarketAddress(owner);
    if (hasId || !next.has(owner)) next.set(owner, wallet);
  }
  const isChanged = [...next].some(([owner, wallet]) => known.get(owner) !== wallet);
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
 * The wallet Activity's Filter holds: one its list names, or an address pasted that no row has
 * named, which may yet prove to be a custody wallet's (`resolveActivityWallet`).
 */
const earnActivityWalletPickSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("listed"), wallet: operationSourceSchema }),
  z.object({ kind: z.literal("pasted"), address: z.string() }),
]);
export type EarnActivityWalletPick = z.infer<typeof earnActivityWalletPickSchema>;

/**
 * The wallet a Filter value names. One address can be a custody wallet's and a customer's at once,
 * so a customer the list names is kept apart from an address only pasted.
 *
 * @param value - A custody wallet's SDP id, or an address (`earnActivityWalletValue`).
 * @param wallets - The custody wallets read so far.
 * @param owners - The customer wallets rows have named.
 * @returns The pick.
 */
export function earnActivityWalletPick(
  value: string,
  wallets: readonly EarnFundingWallet[] | undefined,
  owners: EarnActivityOwners
): EarnActivityWalletPick {
  if (wallets?.some(({ id }) => id === value)) {
    return { kind: "listed", wallet: { walletId: value } };
  }
  return owners.has(value)
    ? { kind: "listed", wallet: { ownerAddress: value } }
    : { kind: "pasted", address: value };
}

/**
 * The wallet to ask the API for, given the one picked. A pasted address is a customer's unless, in
 * All, a custody wallet has it. That holds for one pasted before those wallets are read, which
 * would otherwise list none of its movements. A wallet picked from the list stays as picked.
 *
 * @param pick - The wallet the Filter holds, if any.
 * @param scope - Only All lists both kinds of wallet.
 * @param wallets - The custody wallets read so far.
 * @returns The wallet to filter by.
 */
export function resolveActivityWallet(
  pick: EarnActivityWalletPick | undefined,
  scope: ActivityScope,
  wallets: readonly EarnFundingWallet[] | undefined
): OperationSource | undefined {
  if (pick?.kind !== "pasted") return pick?.wallet;
  const custody =
    scope === "all" ? wallets?.find(({ publicKey }) => publicKey === pick.address) : undefined;
  return custody === undefined ? { ownerAddress: pick.address } : { walletId: custody.id };
}

/**
 * The wallets Activity's Filter offers in a scope, by name: the project's custody wallets, then
 * the customer wallets its rows have named. No read lists every customer wallet, so any other is
 * found by pasting its address (`pastedActivityWallet`), and stays listed while it is the pick.
 *
 * @param input.scope - Whose movements Activity lists; the API filters each by its own wallets.
 * @param input.wallets - The custody wallets.
 * @param input.owners - The customer wallets rows have named.
 * @param input.picked - The wallet filtered by, if any.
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
  picked: OperationSource | undefined;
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
  if (picked !== undefined && "ownerAddress" in picked && !customers.has(picked.ownerAddress)) {
    customers.set(picked.ownerAddress, shortenMarketAddress(picked.ownerAddress));
  }
  return [
    ...custody.sort(byName),
    ...[...customers].map(([address, name]) => walletOption(address, name, address)).sort(byName),
  ];
}

/**
 * The option a pasted address makes: a customer wallet no row has named yet. A custody wallet's
 * own address makes none, since the list finds that wallet by it.
 *
 * @param text - What was typed or pasted, trimmed.
 * @param scope - Organization lists no customer wallet, so there an address makes none.
 * @param wallets - The custody wallets.
 * @returns The option, or null.
 */
export function pastedActivityWallet(
  text: string,
  scope: ActivityScope,
  wallets: readonly EarnFundingWallet[] | undefined
): FilterMenuSearchOption | null {
  if (scope === "organization" || !BASE58_ADDRESS_PATTERN.test(text)) return null;
  if (scope === "all" && wallets?.some(({ publicKey }) => publicKey === text)) return null;
  return walletOption(text, shortenMarketAddress(text), text);
}

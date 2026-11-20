// A step's message as a wallet shows it. The service prints the signer's own labels in the text,
// and an address that no label names stays in full. The page keeps the text as it is, and shows the
// name that the playground knows for such an address beside it. `||` separates the message's
// sections, and `|` the parts of a section.

import type { Wallet } from "@/api";
import { ADDRESS_IN_TEXT } from "@/encoding";
import { MINTS, VAULTS } from "@/known";

export type Token = { text: string } | { address: string; name: string | null };

export function nameOf(address: string, wallets: Wallet[]): string | null {
  return (
    wallets.find((wallet) => wallet.address === address)?.name ??
    MINTS.find((mint) => mint.address === address)?.symbol ??
    VAULTS.find((vault) => vault.address === address)?.name ??
    null
  );
}

/// Each part of `text`, with an address as its own token.
export function tokens(text: string, wallets: Wallet[]): Token[] {
  return text
    .split(ADDRESS_IN_TEXT)
    .filter((part) => part !== "")
    .map((part) =>
      ADDRESS_IN_TEXT.test(part) && part.length >= 32
        ? { address: part, name: nameOf(part, wallets) }
        : { text: part }
    );
}

/// The message's sections, each as its parts: what the intent does first, then the cluster, the
/// expiry and the payer, then each intent's ids and checks.
export function sections(message: string): string[][] {
  return message.split(" || ").map((section) => section.split(" | "));
}

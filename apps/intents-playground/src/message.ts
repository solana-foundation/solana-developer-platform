// A step's message as a wallet shows it: the same text, with each address that the playground
// knows as its name. `||` separates the message's sections, and `|` the parts of a section.

import type { Wallet } from "@/api";
import { MINTS, shortAddress, VAULTS } from "@/known";

export type Token = { text: string } | { address: string; name: string | null };

const ADDRESS = /([1-9A-HJ-NP-Za-km-z]{32,44})/;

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
    .split(ADDRESS)
    .filter((part) => part !== "")
    .map((part) =>
      ADDRESS.test(part) && part.length >= 32
        ? { address: part, name: nameOf(part, wallets) }
        : { text: part }
    );
}

/// The message's sections, each as its parts: what the intent does first, then the cluster, the
/// expiry and the payer, then each intent's ids and checks.
export function sections(message: string): string[][] {
  return message.split(" || ").map((section) => section.split(" | "));
}

export function label(token: Token): string {
  return "text" in token ? token.text : (token.name ?? shortAddress(token.address));
}

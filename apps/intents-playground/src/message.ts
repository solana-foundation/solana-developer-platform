// The console preserves the canonical message sections and lines.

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

/// Blank lines separate sections. Single line breaks separate fields within a section.
export function sections(message: string): string[][] {
  return message.split("\n\n").map((section) => section.split("\n"));
}

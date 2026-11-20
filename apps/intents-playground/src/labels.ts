// Labels (`DESIGN.md`, 4.5). A signer's own book holds the only labels that its signed text prints.
// An organization's list only suggests values for an interface's inputs, because its publisher could
// name a worthless mint USDC. The page adds a book's labels with `labels.add`, through the same loop
// of `POST /v1/intents` as any intent.

import type { Bunker, Input, LabelEntry } from "@/api";
import { MINTS, VAULTS } from "@/known";

/// An organization list's entry, with the organization that publishes the list.
export interface Suggestion extends LabelEntry {
  publisher: string;
}

/// The most entries that the page puts in one `labels.add`.
const ENTRIES_PER_INTENT = 6;

const MAX_LABEL_LENGTH = 30;
const MAX_KIND_LENGTH = 31;

/// The organization that publishes `solana.org/assets`.
export function publisherOf(listId: string): string {
  return listId.split("/")[0] ?? listId;
}

export function suggestionsOf(listId: string, entries: LabelEntry[]): Suggestion[] {
  return entries.map((entry) => ({ ...entry, publisher: publisherOf(listId) }));
}

/// Why the registry refuses `label`, or `null` when it takes it.
export function labelProblem(label: string): string | null {
  if (label.length === 0 || label.length > MAX_LABEL_LENGTH) {
    return `A label holds 1 to ${MAX_LABEL_LENGTH} characters.`;
  }

  if (!/^[ -~]+$/.test(label) || /[|{}]/.test(label) || label.trim() !== label) {
    return "A label is printable ASCII without |, { or }, and does not start or end with a space.";
  }

  return null;
}

export function kindProblem(kind: string): string | null {
  if (kind.length === 0 || kind.length > MAX_KIND_LENGTH) {
    return `A kind holds 1 to ${MAX_KIND_LENGTH} characters.`;
  }

  return /^[a-z0-9.]+$/.test(kind) ? null : "A kind holds a to z, 0 to 9 and dots only.";
}

/// Why `book` refuses `entry`: the book holds the label for another address.
export function bookProblem(book: LabelEntry[], entry: LabelEntry): string | null {
  const holder = book.find((held) => held.label === entry.label && held.address !== entry.address);

  return holder === undefined ? null : `Your book already names ${holder.address} ${entry.label}.`;
}

export function holds(book: LabelEntry[], entry: LabelEntry): boolean {
  return book.some(
    (held) =>
      held.address === entry.address && held.label === entry.label && held.kind === entry.kind
  );
}

/// The entries of a list for addresses that `book` does not label yet. A label that the user chose
/// wins over a list's, so an address in the book is left out. An entry whose label the book holds for
/// another address is left out too, because the book refuses it and the whole intent fails.
export function missingFrom(book: LabelEntry[], entries: LabelEntry[]): LabelEntry[] {
  return entries.filter(
    (entry) =>
      !book.some((held) => held.address === entry.address) && bookProblem(book, entry) === null
  );
}

/// The entries in groups that one `labels.add` each takes.
export function batches(entries: LabelEntry[]): LabelEntry[][] {
  return Array.from({ length: Math.ceil(entries.length / ENTRIES_PER_INTENT) }, (_, index) =>
    entries.slice(index * ENTRIES_PER_INTENT, (index + 1) * ENTRIES_PER_INTENT)
  );
}

/// The kind that a new label of an input's value starts with.
export function inputKind(input: Input): string {
  if (input.labelKind !== null) return input.labelKind;
  if (input.type === "mint") return "mint";

  return input.name === "vault" ? "vault" : "wallet";
}

/// The kind that a new label of an address in a message starts with.
export function addressKind(address: string): string {
  if (MINTS.some((mint) => mint.address === address)) return "mint";

  return VAULTS.some((vault) => vault.address === address) ? "vault" : "wallet";
}

/// A plan of one `labels.add` into the book of a bunker's vault. The bunker signs for the vault, and
/// its owner signs the text.
export function labelsAddRequest(
  bunker: Pick<Bunker, "vault" | "relay">,
  feePayer: string,
  entries: LabelEntry[]
) {
  return {
    spec: "sdp-intents@1.0",
    kind: "plan",
    wallet: { address: bunker.vault, type: "bunker" },
    ...(bunker.relay
      ? { execution: { type: "relay", relay: "local-kora" } }
      : { payers: { fee: feePayer, rent: bunker.vault } }),
    intents: [
      {
        interface: "solana.org/labels.add@^1",
        implementation: "solana.org/sdp.labels.add@^1",
        inputs: {
          owner: bunker.vault,
          addresses: entries.map((entry) => entry.address),
          labels: entries.map((entry) => entry.label),
          kinds: entries.map((entry) => entry.kind),
        },
      },
    ],
  };
}

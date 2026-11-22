import type { Account } from "#/types";

/// The input layout of `intents/crates/verifier-wasm/src/lib.rs`.
export function encodeInput(
  message: Uint8Array,
  accounts: ReadonlyMap<string, Account | null>,
  intents: readonly Uint8Array[],
  book?: string
): Uint8Array {
  const text = new TextEncoder();
  const address = (base58: string) => {
    const bytes = text.encode(base58);

    return [Uint8Array.of(bytes.length), bytes];
  };
  const entry = ([key, account]: [string, Account | null]) =>
    account === null
      ? [...address(key), Uint8Array.of(0)]
      : [
          ...address(key),
          Uint8Array.of(1),
          ...address(account.owner),
          u64(account.lamports),
          u32(account.data.length),
          account.data,
        ];
  // The book follows the intents, so a book with no intents still writes their count.
  const known =
    intents.length === 0 && book === undefined
      ? []
      : [u32(intents.length), ...intents.flatMap((intent) => [u32(intent.length), intent])];
  const parts = [
    u32(message.length),
    message,
    u32(accounts.size),
    ...[...accounts].flatMap(entry),
    ...known,
    ...(book === undefined ? [] : address(book)),
  ];
  const input = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;

  for (const part of parts) {
    input.set(part, offset);
    offset += part.length;
  }

  return input;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);

  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);

  return bytes;
}

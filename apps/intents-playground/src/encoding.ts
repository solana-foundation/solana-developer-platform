// The text encodings of bytes that the service, the wallets, and the RPC use: base58 for addresses
// and signatures, and base64 for messages and proofs.

// biome-ignore lint/security/noSecrets: the base58 alphabet.
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ADDRESS = "[1-9A-HJ-NP-Za-km-z]{32,44}";

/// A base58 address in a text, as a group, so that `split` keeps each address as its own part.
export const ADDRESS_IN_TEXT = new RegExp(`(${ADDRESS})`);

export function isAddress(text: string): boolean {
  return new RegExp(`^${ADDRESS}$`).test(text);
}

export function base58(bytes: Uint8Array): string {
  const value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n);
  const digits = (rest: bigint): string =>
    rest === 0n ? "" : digits(rest / 58n) + ALPHABET.charAt(Number(rest % 58n));
  const zeros = bytes.findIndex((byte) => byte !== 0);

  return "1".repeat(zeros < 0 ? bytes.length : zeros) + digits(value);
}

export function fromBase58(text: string): Uint8Array {
  const value = [...text].reduce((total, character) => {
    const digit = ALPHABET.indexOf(character);

    if (digit < 0) throw new Error(`\`${text}\` is not base58`);

    return total * 58n + BigInt(digit);
  }, 0n);
  const bytes: number[] = [];

  for (let rest = value; rest > 0n; rest /= 256n) bytes.unshift(Number(rest % 256n));

  const zeros = [...text].findIndex((character) => character !== "1");

  return Uint8Array.from([...new Array(zeros < 0 ? text.length : zeros).fill(0), ...bytes]);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

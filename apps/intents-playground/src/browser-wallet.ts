// A browser wallet, such as Solflare, through the Wallet Standard. The page finds each wallet that
// registers, connects one account, and asks it to sign. The wallet sees the transaction bytes, not
// the intent's message, so the page shows the message and the chain checks it.

const CHAIN = "solana:mainnet";

interface StandardAccount {
  address: string;
  publicKey: Uint8Array;
}

export interface StandardWallet {
  name: string;
  icon: string;
  accounts: readonly StandardAccount[];
  features: Readonly<Record<string, unknown>>;
}

interface Registration {
  register: (...wallets: StandardWallet[]) => () => void;
}

type Listener = (wallets: StandardWallet[]) => void;

const registered = new Set<StandardWallet>();
const listeners = new Set<Listener>();

const registration: Registration = {
  register: (...wallets) => {
    for (const wallet of wallets) registered.add(wallet);
    for (const listener of listeners) listener([...registered]);

    return () => {
      for (const wallet of wallets) registered.delete(wallet);
    };
  },
};

/// A wallet that loads after the page registers through this event, and one that loaded before it
/// answers the `app-ready` event.
export function watchWallets(listener: Listener): () => void {
  listeners.add(listener);
  listener([...registered]);

  return () => listeners.delete(listener);
}

window.addEventListener("wallet-standard:register-wallet", (event) => {
  const callback = event instanceof CustomEvent ? event.detail : null;

  if (typeof callback === "function") callback(registration);
});
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registration }));

/// A wallet's feature as a method, or `null` when the wallet does not have it.
function method(wallet: StandardWallet, feature: string, name: string) {
  const value = wallet.features[feature];
  const found = typeof value === "object" && value !== null ? Reflect.get(value, name) : null;

  return typeof found === "function"
    ? (input: unknown) => Reflect.apply(found, value, [input])
    : null;
}

function required(wallet: StandardWallet, feature: string, name: string) {
  const call = method(wallet, feature, name);

  if (call === null) throw new Error(`${wallet.name} does not support ${feature}`);

  return call;
}

export interface Connected {
  wallet: StandardWallet;
  account: StandardAccount;
}

export async function connect(wallet: StandardWallet): Promise<Connected> {
  const answer = await required(wallet, "standard:connect", "connect")({});
  const accounts: unknown = Reflect.get(Object(answer), "accounts");
  const account = Array.isArray(accounts)
    ? accounts.find(isAccount)
    : wallet.accounts.find(isAccount);

  if (account === undefined) throw new Error(`${wallet.name} connected no account`);

  return { wallet, account };
}

function isAccount(value: unknown): value is StandardAccount {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "address") === "string" &&
    Reflect.get(value, "publicKey") instanceof Uint8Array
  );
}

/// The wallet's signature over `message`, which it must sign as given.
export async function signMessage(connected: Connected, message: Uint8Array): Promise<Uint8Array> {
  const answers = await required(
    connected.wallet,
    "solana:signMessage",
    "signMessage"
  )({
    account: connected.account,
    message,
  });
  const signature: unknown = Array.isArray(answers)
    ? Reflect.get(Object(answers[0]), "signature")
    : null;

  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    throw new Error(`${connected.wallet.name} returned no signature`);
  }

  return signature;
}

type Presigned = { address: string; signature: Uint8Array }[];

/// The wallet's signature over the transaction of `message`. The wallet sees the transaction with
/// the signatures of `presigned` in place, and a wallet that changes the message gets refused.
export async function signTransaction(
  connected: Connected,
  message: Uint8Array,
  presigned: Presigned
): Promise<Uint8Array> {
  const layout = transactionLayout(message);
  const position = layout.signers.findIndex((signer) => equal(signer, connected.account.publicKey));

  if (position < 0) throw new Error("the connected account does not sign this transaction");

  const answers = await required(
    connected.wallet,
    "solana:signTransaction",
    "signTransaction"
  )({
    account: connected.account,
    transaction: layout.wire(layout.signers.map((signer) => presignedFor(signer, presigned))),
    chain: CHAIN,
  });
  const signed: unknown = Array.isArray(answers)
    ? Reflect.get(Object(answers[0]), "signedTransaction")
    : null;

  if (!(signed instanceof Uint8Array))
    throw new Error(`${connected.wallet.name} returned no transaction`);

  if (!equal(layout.messageOf(signed), message)) {
    throw new Error(
      `${connected.wallet.name} changed the transaction, so the page does not send it`
    );
  }

  return layout.signatureOf(signed, position);
}

/// The transaction of `message` when `presigned` holds a signature for each of its signers, or
/// `null` when another signer must still sign.
export function signedTransaction(message: Uint8Array, presigned: Presigned): Uint8Array | null {
  const layout = transactionLayout(message);
  const signatures = layout.signers.map((signer) => presignedFor(signer, presigned));

  return signatures.some((signature) => signature.every((byte) => byte === 0))
    ? null
    : layout.wire(signatures);
}

/// The addresses that sign the transaction of `message`, in its order.
export function signerAddresses(message: Uint8Array): string[] {
  return transactionLayout(message).signers.map(base58);
}

function presignedFor(signer: Uint8Array, presigned: Presigned) {
  const address = base58(signer);

  return presigned.find((entry) => entry.address === address)?.signature ?? new Uint8Array(64);
}

interface TransactionLayout {
  message: Uint8Array;
  signers: Uint8Array[];
  wire: (signatures: Uint8Array[]) => Uint8Array;
  messageOf: (transaction: Uint8Array) => Uint8Array;
  signatureOf: (transaction: Uint8Array, position: number) => Uint8Array;
}

const V0_PREFIX = 0x80;
const V1_PREFIX = 0x81;
/// The prefix, the header, the config mask, the blockhash, and the two counts of a v1 message.
const V1_KEYS_OFFSET = 42;

/// A legacy or v0 transaction writes its signatures before the message, with their count, and a v1
/// transaction writes them after it.
function transactionLayout(message: Uint8Array): TransactionLayout {
  const signers = signersOf(message);
  const signaturesLength = signers.length * 64;

  if (message[0] === V1_PREFIX) {
    return {
      message,
      signers,
      wire: (signatures) => concat([message, ...signatures]),
      messageOf: (transaction) => transaction.subarray(0, transaction.length - signaturesLength),
      signatureOf: (transaction, position) =>
        transaction.slice(message.length + position * 64, message.length + (position + 1) * 64),
    };
  }

  const count = shortVec(signers.length);
  const start = count.length;

  return {
    message,
    signers,
    wire: (signatures) => concat([count, ...signatures, message]),
    messageOf: (transaction) => transaction.subarray(start + signaturesLength),
    signatureOf: (transaction, position) =>
      transaction.slice(start + position * 64, start + (position + 1) * 64),
  };
}

function signersOf(message: Uint8Array): Uint8Array[] {
  const versioned = message[0] === V0_PREFIX ? 1 : 0;
  const v1 = message[0] === V1_PREFIX;
  const header = v1 ? 1 : versioned;
  const required = message[header] ?? 0;
  const keysAt = v1 ? V1_KEYS_OFFSET : header + 3 + shortVecLength(message, header + 3);

  return Array.from({ length: required }, (_, index) =>
    message.slice(keysAt + index * 32, keysAt + (index + 1) * 32)
  );
}

function shortVec(value: number): Uint8Array {
  const bytes: number[] = [];

  for (let rest = value; ; rest >>= 7) {
    if (rest < 0x80) {
      bytes.push(rest);

      return Uint8Array.from(bytes);
    }

    bytes.push((rest & 0x7f) | 0x80);
  }
}

/// The number of bytes of the compact length at `offset`.
function shortVecLength(bytes: Uint8Array, offset: number): number {
  const ends = [0, 1, 2].findIndex((index) => ((bytes[offset + index] ?? 0) & 0x80) === 0);

  return ends < 0 ? 3 : ends + 1;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  parts.reduce((offset, part) => {
    out.set(part, offset);

    return offset + part.length;
  }, 0);

  return out;
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

// biome-ignore lint/security/noSecrets: the base58 alphabet.
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  const value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n);
  const digits = (rest: bigint): string =>
    rest === 0n ? "" : digits(rest / 58n) + ALPHABET.charAt(Number(rest % 58n));
  const zeros = bytes.findIndex((byte) => byte !== 0);

  return "1".repeat(zeros < 0 ? bytes.length : zeros) + digits(value);
}

/// `sha256("TSPP/derive/v1")`: the application domain of the Privacy Rings key derivation.
const DERIVATION_DOMAIN = Uint8Array.from([
  0x1d, 0x32, 0xa8, 0x85, 0x33, 0xaf, 0x12, 0xd3, 0x5e, 0x5a, 0xc6, 0xfc, 0xe8, 0x17, 0xa4, 0xcb,
  0x81, 0x0b, 0xcc, 0x41, 0x15, 0x38, 0x6b, 0x14, 0xa7, 0x8e, 0x8b, 0x2e, 0xf0, 0x9d, 0x86, 0x4c,
]);
const OFFCHAIN_MAGIC = new TextEncoder().encode("solana offchain");

/// allow-verbose: a wire format that the wallet signs byte for byte.
/// The offchain message v0 that a Privacy Rings wallet signs to derive its private keys: the
/// signing domain `0xff "solana offchain"`, version 0, the application domain, format 0, one
/// signer, the signer's key, the payload's length as a little-endian u16, and `TSPP/derive/v1`.
/// Helius's SDK accepts only a signature over these exact bytes.
export function derivationMessage(publicKey: Uint8Array): Uint8Array {
  const payload = new TextEncoder().encode("TSPP/derive/v1");

  return concat([
    Uint8Array.of(0xff),
    OFFCHAIN_MAGIC,
    Uint8Array.of(0),
    DERIVATION_DOMAIN,
    Uint8Array.of(0, 1),
    publicKey,
    Uint8Array.of(payload.length & 0xff, payload.length >> 8),
    payload,
  ]);
}

/// Whether `signature` is the account's Ed25519 signature over `message`.
export async function verifySignature(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(publicKey), "Ed25519", false, [
    "verify",
  ]);

  return crypto.subtle.verify("Ed25519", key, Uint8Array.from(signature), Uint8Array.from(message));
}

type ConnectedListener = (connected: Connected | null) => void;

let current: Connected | null = null;
const connectedListeners = new Set<ConnectedListener>();

/// The page's connected wallet, which every component reads through `useConnectedWallet`.
export const connectedWallet = {
  get: (): Connected | null => current,
  set: (connected: Connected | null) => {
    current = connected;
    for (const listener of connectedListeners) listener(connected);
  },
  subscribe: (listener: ConnectedListener) => {
    connectedListeners.add(listener);

    return () => connectedListeners.delete(listener);
  },
};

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

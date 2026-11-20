// What the e2e scripts and the playground setup share: the surfnet's RPC, calls to the service and
// the local wallet, keypair files, the CLI, and the mainnet addresses that the flows use.

import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const CLI = new URL("../target/debug/sdp-intents", import.meta.url).pathname;
const ROOT = new URL("..", import.meta.url).pathname;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SYSTEM = "11111111111111111111111111111111";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const JUPITER_USDT_VAULT = "F7tLdeF2YZZex9MR8HgGggyFiz7UU2UgUube2tmfwNPE";
export const JUPITER_SHARES = "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A";
export const KAMINO_USDC_VAULT = "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E";
export const KAMINO_USDC_SHARES = "7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS";
export const REGISTRY = "9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp";
/// The registry address of the organization `solana.org`.
export const ORGANIZATION = "8Zth9xaiuwMGKHhdh3hWbFHSE8fhwseKnTKUa75VAEnp";
/// The receiving wallet of the stand-in provider, which `testProvider.vault.requestDeposit` pins.
export const PROVIDER_WALLET = "ProviderWa11et11111111111111111111111111111";

export function base58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);

  let text = "";
  for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text;

  const zeros = bytes.findIndex((byte) => byte !== 0);
  return "1".repeat(zeros === -1 ? bytes.length : zeros) + text;
}

export function fromBase58(text) {
  let value = 0n;
  for (const character of text) value = value * 58n + BigInt(ALPHABET.indexOf(character));

  const bytes = [];
  for (; value > 0n; value /= 256n) bytes.unshift(Number(value % 256n));

  const zeros = text.length - text.replace(/^1+/, "").length;
  return Buffer.from([...new Array(zeros).fill(0), ...bytes]);
}

/// Places an active address lookup table at `address` that holds `addresses`. Its header is the
/// tag of a table, a deactivation slot of `u64::MAX`, and zeros to 56 bytes.
export async function setLookupTable(rpc, address, addresses) {
  const header = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.alloc(8, 0xff), Buffer.alloc(44)]);
  const data = Buffer.concat([header, ...addresses.map(fromBase58)]);
  const owner = "AddressLookupTab1e1111111111111111111111111";

  await rpc("surfnet_setAccount", [address, { lamports: 100_000_000, owner, data: data.toString("hex") }]);
}

/// A JSON-RPC client of `url`, which throws on an error answer.
export function rpcClient(url) {
  return async (method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const { result, error } = await response.json();

    if (error) throw new Error(`${method}: ${JSON.stringify(error)}`);

    return result;
  };
}

/// A JSON call to the service or the local wallet at `base`: a GET without `body`, else a POST. It
/// throws on an error answer.
export async function call(base, path, body) {
  const init =
    body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const answer = await (await fetch(`${base}${path}`, init)).json();

  if (answer.error) {
    const details = answer.error.details === undefined ? "" : `\n${JSON.stringify(answer.error.details)}`;
    throw new Error(`${path}: ${answer.error.message}${details}`);
  }

  return answer;
}

export function expect(condition, text) {
  if (!condition) throw new Error(`FAILED: ${text}`);

  console.log(`  ok: ${text}`);
}

/// The first value of `read` that `done` accepts, or `undefined` after `attempts` reads.
export async function poll(read, done, { attempts, intervalMs }) {
  for (let attempt = 1; ; attempt += 1) {
    const value = await read();

    if (done(value)) return value;

    if (attempt === attempts) return undefined;

    await sleep(intervalMs);
  }
}

/// The base units of `mint` that `owner` holds, in all of its token accounts.
export async function tokenAmount(rpc, owner, mint) {
  const accounts = await rpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed" }]);

  return accounts.value.reduce((total, { account }) => total + BigInt(account.data.parsed.info.tokenAmount.amount), 0n);
}

/// The book of `owner` once it holds `count` entries, else as it is after 20 reads. The service's
/// cache can hold the book as missing for a moment after the intent that creates it lands.
export async function bookOf(service, owner, count) {
  const read = () => call(service, `/v1/labels/book/${owner}`);

  return (await poll(read, (book) => book.entries.length >= count, { attempts: 20, intervalMs: 500 })) ?? read();
}

/// The whole intents of a planned step, which a private intent's message renders from.
export function intentsOf(plan) {
  const intents = (plan.intents ?? []).map((planned) => planned.intent);

  return plan.flowIntent ? [...intents, plan.flowIntent] : intents;
}

/// A new Ed25519 key that stands in for a browser wallet, which signs bytes and text only.
export async function textSigner() {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const sign = async (bytes) => new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes));

  return {
    address: base58(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))),
    sign,
    /// The signature of the UTF-8 text, in base58.
    signText: async (text) => base58(await sign(new TextEncoder().encode(text))),
  };
}

/// Publishes every definition to the registry with `authority`, the registry's upgrade authority and
/// admin. `init-registry` changes nothing when the config exists.
export async function publishDefinitions(rpc, url, authority) {
  const registry = ["--rpc", url, "--keypair", authority.path];
  await rpc("surfnet_setProgramAuthority", [REGISTRY, authority.address]);
  cli("init-registry", ...registry, "--admin", authority.address);

  if (!cli("plan", ...registry).includes("holds every definition")) {
    cli("apply", ...registry);
  }

  console.log("the registry holds every definition");
}

/// A keypair file in the Solana CLI's format: the 32-byte secret, then the 32-byte public key. With
/// `keep`, an existing file stays, so its address does not change between runs.
export function keypair(folder, name, { keep = false } = {}) {
  const path = `${folder}${name}.json`;

  if (keep && existsSync(path)) {
    return { path, address: base58(JSON.parse(readFileSync(path, "utf8")).slice(32)) };
  }

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const secret = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  writeFileSync(path, JSON.stringify([...secret, ...pub]));

  return { path, address: base58(pub) };
}

export function cli(...args) {
  return execFileSync(CLI, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

/// The CLI's exit status and both outputs, for a command that is expected to fail.
export function cliOutcome(...args) {
  const run = spawnSync(CLI, args, { cwd: ROOT, encoding: "utf8" });

  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

// A bunker on the playground's surfnet, as a browser wallet drives it: an Ed25519 key that signs
// text only, a vault that holds the funds, and a local wallet that pays the fees. Run it after
// `just playground`:
//
//   node e2e/bunker.mjs [rpc]
//
// It sends 1 USDC from the vault to bob, then shows the bunker refuse other text and a replay.

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const SERVICE = "http://127.0.0.1:8787";
const WALLET = "http://127.0.0.1:8794";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const { result, error } = await response.json();

  if (error) throw new Error(`${method}: ${JSON.stringify(error)}`);

  return result;
}

async function call(base, path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const answer = await (await fetch(`${base}${path}`, init)).json();

  if (answer.error) throw new Error(`${path}: ${answer.error.message}`);

  return answer;
}

function base58(bytes) {
  let value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n);
  let text = "";

  for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text;

  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + text;
}

function expect(condition, text) {
  if (!condition) throw new Error(`FAILED: ${text}`);

  console.log(`  ok: ${text}`);
}

async function tokenAmount(owner, mint) {
  const accounts = await rpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed" }]);

  return accounts.value.reduce((total, { account }) => total + BigInt(account.data.parsed.info.tokenAmount.amount), 0n);
}

const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const owner = base58(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
const sign = async (text) =>
  base58(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(text))));

const wallets = (await call(WALLET, "/wallets")).wallets;
const payer = wallets.find((wallet) => wallet.name === "treasury").address;
const bob = wallets.find((wallet) => wallet.name === "bob").address;
const alice = wallets.find((wallet) => wallet.name === "alice").address;
const bunker = await call(SERVICE, `/v1/bunker/${owner}`);
console.log(`owner ${owner}, vault ${bunker.vault}, nonce ${bunker.nonce}`);

await rpc("surfnet_setAccount", [bunker.vault, { lamports: 1_000_000_000 }]);
await rpc("surfnet_setTokenAccount", [bunker.vault, USDC, { amount: 10_000_000, state: "initialized" }, TOKEN_PROGRAM]);

const transfer = {
  spec: "sdp-intents@1.0",
  kind: "plan",
  payers: { fee: payer },
  options: { validForSeconds: 300 },
  intents: [
    {
      interface: "solana.org/token.transfer@^1",
      implementation: "solana.org/spl-token-transfer@^1",
      inputs: { from: bunker.vault, to: bob, mint: USDC, amount: "1000000", memo: null },
    },
  ],
};

/// Prepares the transfer, has the owner sign `text(prepared)`, and sends it with `feePayer`. The
/// Ed25519 instruction carries the signed text, so the runtime accepts the signature and only the
/// bunker can refuse it.
async function send(text = (prepared) => prepared.text, feePayer = payer, prepared = null) {
  prepared ??= await call(SERVICE, "/v1/bunker/prepare", { owner, request: transfer });
  const signed = text(prepared);
  const signature = await sign(signed);
  const built = await call(SERVICE, "/v1/bunker/transaction", {
    owner,
    call: { ...prepared.call, text: signed },
    signature,
    feePayer,
  });
  const unverified = [...Array(built.instructions).keys()];
  const sent = await call(WALLET, "/send", { message: built.transaction.messageBytes, presigned: [], unverified });

  return { prepared, sent };
}

/// The bunker's error code of a failed send: 6000 plus the variant's index in `BunkerError`.
const WRONG_TEXT = "0x1774";

console.log("the owner signs the text, and the payer sends it");
const bobBefore = await tokenAmount(bob, USDC);
const first = await send();
console.log(`  text: ${first.prepared.text}`);
console.log(`  landed: ${first.sent.signature}`);
expect((await tokenAmount(bob, USDC)) - bobBefore === 1_000_000n, "bob holds 1 USDC more");
expect((await tokenAmount(bunker.vault, USDC)) === 9_000_000n, "the vault holds 9 USDC");
expect((await call(SERVICE, `/v1/bunker/${owner}`)).nonce === "1", "the nonce counts up");

console.log("the bunker refuses other text");
const other = await send((prepared) => prepared.text.replace("transfer 1 of", "transfer 2 of")).then(
  () => "",
  (error) => error.message,
);
expect(other.includes(WRONG_TEXT), "text that the registry did not render fails with WrongText");

console.log("the bunker refuses a replay");
const firstExecute = first.prepared.call.instructions.slice(-1);
const replay = { ...first.prepared, call: { ...first.prepared.call, instructions: firstExecute } };
const replayed = await send(undefined, alice, replay).then(
  () => "",
  (error) => error.message,
);
expect(replayed.includes(WRONG_TEXT), "the first text, sent again by another payer, names a used nonce");
expect((await tokenAmount(bunker.vault, USDC)) === 9_000_000n, "the vault still holds 9 USDC");

console.log("the vault sends SOL, as a system account");
const solTransfer = {
  ...transfer,
  intents: [
    {
      interface: "solana.org/token.transfer@^1",
      implementation: "solana.org/system-transfer@^1",
      inputs: { from: bunker.vault, to: bob, mint: "11111111111111111111111111111111", amount: "100000000" },
    },
  ],
};
const bobLamports = (await rpc("getBalance", [bob])).value;
const preparedSol = await call(SERVICE, "/v1/bunker/prepare", { owner, request: solTransfer });
console.log(`  text: ${preparedSol.text}`);
await send(undefined, payer, preparedSol);
expect((await rpc("getBalance", [bob])).value - bobLamports === 100_000_000, "bob holds 0.1 SOL more");

console.log("the bunker refuses another key's signature");
const intruder = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const intruderKey = base58(new Uint8Array(await crypto.subtle.exportKey("raw", intruder.publicKey)));
const preparedOther = await call(SERVICE, "/v1/bunker/prepare", { owner, request: transfer });
const intruderSignature = base58(
  new Uint8Array(await crypto.subtle.sign("Ed25519", intruder.privateKey, new TextEncoder().encode(preparedOther.text))),
);
const intruderBuilt = await call(SERVICE, "/v1/bunker/transaction", {
  owner: intruderKey,
  call: preparedOther.call,
  signature: intruderSignature,
  feePayer: payer,
});
const intruded = await call(WALLET, "/send", {
  message: intruderBuilt.transaction.messageBytes,
  presigned: [],
  unverified: [...Array(intruderBuilt.instructions).keys()],
}).then(
  () => "",
  (error) => error.message,
);
expect(intruded.includes("0x1773"), "a valid signature by another key fails with WrongSigner");
expect((await tokenAmount(bunker.vault, USDC)) === 9_000_000n, "the vault still holds 9 USDC");

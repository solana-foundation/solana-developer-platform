// A bunker on the playground's surfnet, as a browser wallet drives it: an Ed25519 key that signs
// text only, a vault that holds the funds, and a local wallet that pays the fees. Run it after
// `just playground`:
//
//   node e2e/bunker.mjs [rpc]
//
// It sends 1 USDC from the vault to bob, then shows the bunker refuse other text and a replay.

import { SYSTEM, TOKEN_PROGRAM, USDC, bookOf, call, expect, poll, rpcClient, textSigner, tokenAmount } from "./surfnet.mjs";

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const SERVICE = "http://127.0.0.1:8787";
const WALLET = "http://127.0.0.1:8794";
const rpc = rpcClient(RPC);

const ownerKey = await textSigner();
const owner = ownerKey.address;

const wallets = (await call(WALLET, "/wallets")).wallets;
const payer = wallets.find((wallet) => wallet.name === "treasury").address;
const bob = wallets.find((wallet) => wallet.name === "bob").address;
const bunker = await call(SERVICE, `/v1/bunker/${owner}`);
const setup = await call(SERVICE, "/v1/wallets", {
  type: "bunker", owner, payers: { fee: payer },
});
if (setup.transaction) {
  await call(WALLET, "/send", { message: setup.transaction.messageBytes, presigned: [] });
}
await poll(() => call(SERVICE, `/v1/bunker/${owner}`), (wallet) => wallet.walletRegistered, { attempts: 40, intervalMs: 100 });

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
      implementation: "solana.org/splToken.transfer@^1",
      inputs: { from: bunker.vault, to: bob, mint: USDC, amount: "1000000", memo: null },
    },
  ],
};

/// Runs the loop for `request` with the bunker as its signer: the owner signs the step's text, and
/// the payer's wallet sends the transaction that carries the signature. A test changes what reaches
/// the bunker by editing `progress`, as a lying service or caller could: `edit` rewrites the call's
/// text, `signer` signs in place of the owner, and `started` replays an earlier answer.
async function send({ request = transfer, edit = (call) => call, signer = ownerKey, started = null } = {}) {
  started ??= await call(SERVICE, "/v1/intents", { ...request, wallet: { address: bunker.vault, type: "bunker" } });
  const [step] = started.next.steps;
  const progress = structuredClone(started.progress);
  const text = progress.steps[step.name].text;
  text.call = edit(text.call);
  progress.signer = { bunker: signer.address };
  const signature = await signer.signText(text.call.text);
  const answer = await call(SERVICE, "/v1/intents/continue", { progress, signatures: [signature] });
  const [built] = answer.next.steps;
  const sent = await call(WALLET, "/send", { message: built.transaction.messageBytes, presigned: [] });
  await nextNonce(text.call.text);

  return { started, text: step.text, sent };
}

/// Waits until the service reads the nonce after the one that `text` names. The service caches the
/// bunker's account for a moment, and a text planned with the old nonce fails as WrongAuthorization.
async function nextNonce(text) {
  const used = Number(/ \| nonce (\d+) \| /.exec(text)?.[1]);

  await poll(() => call(SERVICE, `/v1/bunker/${owner}`), (bunker) => Number(bunker.nonce) > used, { attempts: 20, intervalMs: 250 });
}

/// The registry rejects a signature that does not match the canonical message.
const WRONG_AUTHORIZATION = "0x17af";

console.log("the owner signs the text, and the payer sends it");
const bobBefore = await tokenAmount(rpc, bob, USDC);
const first = await send();
console.log(`  text: ${first.text}`);
console.log(`  landed: ${first.sent.signature}`);
expect((await tokenAmount(rpc, bob, USDC)) - bobBefore === 1_000_000n, "bob holds 1 USDC more");
expect((await tokenAmount(rpc, bunker.vault, USDC)) === 9_000_000n, "the vault holds 9 USDC");
expect((await call(SERVICE, `/v1/bunker/${owner}`)).nonce === "1", "the nonce counts up");

console.log("the bunker refuses other text");
const other = await send({ edit: (call) => ({ ...call, text: call.text.replace("transfer 1 of", "transfer 2 of") }) }).then(
  () => "",
  (error) => error.message,
);
expect(other.includes(WRONG_AUTHORIZATION), "text that the registry did not render fails with WrongAuthorization");

console.log("the bunker refuses a replay");
const replayed = await send({ started: first.started, edit: (call) => ({ ...call, computeUnitLimit: call.computeUnitLimit + 1, instructions: call.instructions.slice(-1) }) }).then(
  () => "",
  (error) => error.message,
);
expect(replayed.includes(WRONG_AUTHORIZATION), "the first text, sent again, names a used nonce");
expect((await tokenAmount(rpc, bunker.vault, USDC)) === 9_000_000n, "the vault still holds 9 USDC");

console.log("the vault sends SOL, as a system account");
const solTransfer = {
  ...transfer,
  intents: [
    {
      interface: "solana.org/token.transfer@^1",
      implementation: "solana.org/system.token.transfer@^1",
      inputs: { from: bunker.vault, to: bob, mint: SYSTEM, amount: "100000000" },
    },
  ],
};
const bobLamports = (await rpc("getBalance", [bob])).value;
const sentSol = await send({ request: solTransfer });
console.log(`  text: ${sentSol.text}`);
expect((await rpc("getBalance", [bob])).value - bobLamports === 100_000_000, "bob holds 0.1 SOL more");

console.log("the bunker refuses another key's signature");
const intruded = await send({ signer: await textSigner() }).then(
  () => "",
  (error) => error.message,
);
expect(intruded.includes("the signature is not the owner's signature"), "the service rejects another key despite forged progress metadata");
expect((await tokenAmount(rpc, bunker.vault, USDC)) === 9_000_000n, "the vault still holds 9 USDC");

console.log("the vault labels USDC and bob by intent, and the next text prints the labels");
const addLabels = {
  ...transfer,
  intents: [
    {
      interface: "solana.org/labels.add@^1",
      implementation: "solana.org/sdp.labels.add@^1",
      inputs: { owner: bunker.vault, addresses: [USDC, bob], labels: ["USDC", "Bob"], kinds: ["mint", "wallet"] },
    },
  ],
};
const labelsAdded = await send({ request: addLabels });
console.log(`  text: ${labelsAdded.text}`);
expect(labelsAdded.text.startsWith(`label [${USDC}, ${bob}] as [USDC, Bob]`), "the text of labels.add shows each address in full");
const book = await bookOf(SERVICE, bunker.vault, 2);
expect(book.address === bunker.book && book.entries.length === 2, "the vault's book holds its 2 labels");

const bobBeforeLabels = await tokenAmount(rpc, bob, USDC);
const labeledSend = await send();
console.log(`  text: ${labeledSend.text}`);
expect(
  labeledSend.text.startsWith(`transfer 1 of USDC from ${bunker.vault} to Bob || `),
  "the owner's text names USDC and bob by the vault's own labels, and the bunker checks the same text",
);
expect((await tokenAmount(rpc, bob, USDC)) - bobBeforeLabels === 1_000_000n, "bob holds 1 USDC more");

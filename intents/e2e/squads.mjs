// A bunker as a member of a Squads v4 multisig on a surfnet that forks mainnet, through the service:
// the owner signs the text of a proposal, an approval, and an execution of a SOL transfer from the
// multisig's vault, and a local wallet pays. The proposal states the transfer as an intent, and the
// vote and the execution carry it as their witness. Run it on a surfnet with the programs placed:
//
//   just surfnet
//   node programs/tools/deploy-surfnet.mjs
//   node e2e/squads.mjs [rpc]
//
// `SERVICE_PORT` and `WALLET_PORT` move the service and the wallet that it starts, beside a running
// playground.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { REGISTRY, base58, cli, keypair, rpcClient } from "./surfnet.mjs";

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const SERVICE_PORT = process.env.SERVICE_PORT ?? "8787";
const WALLET_PORT = process.env.WALLET_PORT ?? "8794";
const SERVICE = `http://127.0.0.1:${SERVICE_PORT}`;
const WALLET = `http://127.0.0.1:${WALLET_PORT}`;
const SOL = 1_000_000_000n;
const WALLETS = new URL("../target/squads-e2e/wallets/", import.meta.url).pathname;
const rpc = rpcClient(RPC);
/// Surfpool serves its WebSocket on the port after its RPC port.
const WS = (() => {
  const url = new URL(RPC);
  url.protocol = "ws:";
  url.port = String(Number(url.port) + 1);

  return url.toString();
})();

function expect(condition, text) {
  if (!condition) throw new Error(`FAILED: ${text}`);

  console.log(`  ok: ${text}`);
}

async function call(base, path, body) {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const answer = await (await fetch(`${base}${path}`, body === undefined ? {} : init)).json();

  if (answer.error) throw new Error(`${path}: ${answer.error.message}`);

  return answer;
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await fetch(url).then(() => true, () => false)) return;

    await sleep(500);
  }

  throw new Error(`${url} did not start`);
}

async function lamports(address) {
  return BigInt((await rpc("getAccountInfo", [address, { encoding: "base64" }])).value?.lamports ?? 0);
}

/// The multisig's last transaction index, after its discriminator, create key, config authority,
/// threshold, and time lock.
async function lastIndex(multisig) {
  const account = await rpc("getAccountInfo", [multisig, { encoding: "base64" }]);

  return Buffer.from(account.value.data[0], "base64").readBigUInt64LE(8 + 32 + 32 + 2 + 4);
}

mkdirSync(WALLETS, { recursive: true });
const authority = keypair(WALLETS, "authority", { keep: true });
const [treasury, proposer, bob] = ["treasury", "proposer", "bob"].map((name) => keypair(WALLETS, name, { keep: true }));

for (const { address } of [authority, treasury, proposer]) {
  await rpc("surfnet_setAccount", [address, { lamports: 100_000_000_000 }]);
}

const registry = ["--rpc", RPC, "--keypair", authority.path];
await rpc("surfnet_setProgramAuthority", [REGISTRY, authority.address]);
cli("init-registry", ...registry, "--admin", authority.address);

if (!cli("plan", ...registry).includes("holds every definition")) {
  cli("apply", ...registry);
}

console.log("the registry holds every definition");

const children = [
  spawn(new URL("../target/debug/sdp-intents-service", import.meta.url).pathname, ["--rpc", RPC, "--ws", WS, "--listen", `127.0.0.1:${SERVICE_PORT}`], {
    stdio: "inherit",
  }),
  spawn(
    new URL("../target/debug/sdp-intents-local-wallet", import.meta.url).pathname,
    ["--rpc", RPC, "--wallets", WALLETS, "--listen", `127.0.0.1:${WALLET_PORT}`, "--service", SERVICE],
    { stdio: "inherit" },
  ),
];
process.on("exit", () => children.forEach((child) => child.kill()));
await waitFor(`${SERVICE}/health`);
await waitFor(`${WALLET}/wallets`);

const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const owner = base58(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
const sign = async (text) =>
  base58(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(text))));
const bunker = await call(SERVICE, `/v1/bunker/${owner}`);
await rpc("surfnet_setAccount", [bunker.vault, { lamports: 1_000_000_000 }]);

const created = cli("squads-create", "--rpc", RPC, "--keypair", proposer.path, "--member", `${bunker.vault}:7`);
const multisig = created.match(/multisig (\S+)/)[1];
const vault = created.match(/vault (\S+)/)[1];
await rpc("surfnet_setAccount", [vault, { lamports: 5_000_000_000 }]);
console.log(`multisig ${multisig}, its vault ${vault}, the bunker's vault ${bunker.vault}`);

const transfer = {
  interface: "solana.org/token.transfer@^1",
  implementation: "solana.org/system-transfer@^1",
  inputs: { from: vault, to: bob.address, mint: "11111111111111111111111111111111", amount: (SOL / 10n).toString(), memo: null },
};

/// A plan of one intent that the bunker's vault signs and the treasury pays for.
const plan = (intent) => ({
  spec: "sdp-intents@1.0",
  kind: "plan",
  payers: { fee: treasury.address },
  options: { validForSeconds: 300 },
  intents: [intent],
});

/// Prepares `request` for the bunker, has the owner sign its text, and has the wallet send it.
async function send(request) {
  const prepared = await call(SERVICE, "/v1/bunker/prepare", { owner, request });
  const signature = await sign(prepared.text);
  const built = await call(SERVICE, "/v1/bunker/transaction", { owner, call: prepared.call, signature, feePayer: treasury.address });
  const unverified = [...Array(built.instructions).keys()];
  const sent = await call(WALLET, "/send", { message: built.transaction.messageBytes, presigned: [], unverified });

  return { text: prepared.text, signature: sent.signature };
}

const index = ((await lastIndex(multisig)) + 1n).toString();
const member = { member: bunker.vault, multisig, transactionIndex: index };

console.log("the bunker proposes the transfer");
const proposed = await send(
  plan({ interface: "solana.org/multisig.propose@^1", implementation: "solana.org/squads-v4-propose@^1", inputs: { ...member, transaction: transfer } }),
);
console.log(`  text: ${proposed.text}`);
expect(proposed.text.includes(`transfer 0.1 SOL from ${vault} to ${bob.address}, guaranteed onchain: `), "the text shows the transfer and its guarantees");

const witnessed = (verb) => ({
  interface: `solana.org/multisig.${verb}@^1`,
  implementation: `solana.org/squads-v4-${verb}@^1`,
  inputs: member,
  witnesses: [{ ...transfer, rentPayer: vault }],
});

console.log("the bunker approves it");
const approved = await send(plan(witnessed("approve")));
console.log(`  text: ${approved.text}`);
expect(approved.text.startsWith(`approve Squads transaction ${index} of ${multisig}`), "the text names the transaction");

console.log("the bunker executes it");
const bobBefore = await lamports(bob.address);
const executed = await send(plan(witnessed("execute")));
console.log(`  text: ${executed.text}`);
expect((await lamports(bob.address)) - bobBefore === SOL / 10n, "bob holds 0.1 SOL more");

console.log("done");
process.exit(0);

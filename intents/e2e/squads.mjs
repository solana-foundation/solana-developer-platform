// A bunker as a member of a Squads v4 multisig on a surfnet that forks mainnet, through the service:
// the owner signs the text of a proposal, an approval, and an execution of a SOL transfer from the
// multisig's vault, and a local wallet pays. The proposal states the transfer as an intent. The vote
// and the execution send no witness: the service reads it from the stored transaction's check. A text
// names the vault `the multisig's vault 0`, and the bunker's vault by its address. Then the
// bunker proposes, approves, and executes a release of a program whose upgrade authority is the
// vault: a static flow that upgrades the program and sets its IDL. Last, a keypair authority
// releases a program through `POST /v1/intents`, which packs both steps into one transaction.
// Run it on a surfnet with the programs placed:
//
//   just surfnet
//   node programs/tools/deploy-surfnet.mjs
//   node e2e/squads.mjs [rpc]
//
// `SERVICE_PORT` and `WALLET_PORT` move the service and the wallet that it starts, beside a running
// playground.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { SYSTEM, call, cli, expect, fromBase58, intentsOf, keypair, poll, publishDefinitions, rpcClient, textSigner } from "./surfnet.mjs";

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

async function waitFor(url) {
  const up = await poll(() => fetch(url).then(() => true, () => false), (answered) => answered, { attempts: 120, intervalMs: 500 });

  if (up === undefined) throw new Error(`${url} did not start`);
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

await publishDefinitions(rpc, RPC, authority);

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

const { address: owner, signText } = await textSigner();
const bunker = await call(SERVICE, `/v1/bunker/${owner}`);
const setup = await call(SERVICE, "/v1/wallets", {
  type: "bunker", owner, payers: { fee: treasury.address },
});
if (setup.transaction) {
  await call(WALLET, "/send", { message: setup.transaction.messageBytes, presigned: [] });
}
await poll(() => call(SERVICE, `/v1/bunker/${owner}`), (wallet) => wallet.walletRegistered, { attempts: 40, intervalMs: 100 });

await rpc("surfnet_setAccount", [bunker.vault, { lamports: 1_000_000_000 }]);

const created = cli("squads-create", "--rpc", RPC, "--keypair", proposer.path, "--member", `${bunker.vault}:7`);
const multisig = created.match(/multisig (\S+)/)[1];
const vault = created.match(/vault (\S+)/)[1];
await rpc("surfnet_setAccount", [vault, { lamports: 5_000_000_000 }]);
console.log(`multisig ${multisig}, its vault ${vault}, the bunker's vault ${bunker.vault}`);

const transfer = {
  interface: "solana.org/token.transfer@^1",
  implementation: "solana.org/system.token.transfer@^1",
  inputs: { from: vault, to: bob.address, mint: SYSTEM, amount: (SOL / 10n).toString(), memo: null },
};

/// A plan of one intent that the bunker's vault signs and the treasury pays for.
const plan = (intent) => ({
  spec: "sdp-intents@1.0",
  kind: "plan",
  payers: { fee: treasury.address },
  options: { validForSeconds: 300 },
  intents: [intent],
});

/// Runs the loop for `request` with the bunker as its signer: the owner signs the step's text, and
/// the wallet sends the transaction that carries the signature.
async function send(request) {
  const started = await call(SERVICE, "/v1/intents", { ...request, wallet: { address: bunker.vault, type: "bunker" } });
  const [step] = started.next.steps;
  const signature = await signText(step.text);
  const answer = await call(SERVICE, "/v1/intents/continue", { progress: started.progress, signatures: [signature] });
  const [built] = answer.next.steps;
  const sent = await call(WALLET, "/send", { message: built.transaction.messageBytes, presigned: [] });
  await confirmed(sent.signature);

  return { text: step.text, signature: sent.signature };
}

/// Waits until the cluster confirms `signature`, so that the next step plans on its result. The
/// service serves an account that it read as absent for 400 ms more (`DEFAULT_MAX_AGE`), so the wait
/// lasts past that too.
async function confirmed(signature) {
  const status = await poll(
    async () => (await rpc("getSignatureStatuses", [[signature]])).value[0],
    (seen) => Boolean(seen?.err) || seen?.confirmationStatus === "confirmed" || seen?.confirmationStatus === "finalized",
    { attempts: 60, intervalMs: 500 },
  );

  if (status === undefined) throw new Error(`${signature} did not confirm`);
  if (status.err) throw new Error(`${signature} failed: ${JSON.stringify(status.err)}`);

  await sleep(500);
}

const index = ((await lastIndex(multisig)) + 1n).toString();
const member = { member: bunker.vault, multisig, transactionIndex: index };

console.log("the bunker proposes the transfer, which the stored checks refuse after an hour");
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
const proposed = await send(
  plan({
    interface: "solana.org/multisig.propose@^1",
    implementation: "solana.org/squads.v4.propose@^1",
    inputs: { ...member, transaction: transfer, expiresAt: String(expiresAt) },
  }),
);
console.log(`  text: ${proposed.text}`);
const VAULT_LABEL = "the multisig's vault 0";
const refusesAfter = `the registry checks it again when it runs, and refuses it after ${new Date(expiresAt * 1000).toISOString().replace(".000Z", "Z")}`;
expect(proposed.text.includes(`propose Squads transaction ${index} of ${multisig} as ${bunker.vault}: `), "the text names the bunker's vault by its address");
expect(proposed.text.includes(`transfer 0.1 SOL from ${VAULT_LABEL} to ${bob.address}; ${refusesAfter}\n\n`), "the text shows the transfer, with the vault by its label, and the expiry");

/// A vote names the stored transaction only. The service reads the stored intent from its check.
const vote = (verb, inputs = member) => ({
  interface: `solana.org/multisig.${verb}@^1`,
  implementation: `solana.org/squads.v4.${verb}@^1`,
  inputs,
});

const previewed = await call(SERVICE, "/v1/prepare", plan(vote("approve")));
const [found] = previewed.intents[0].foundWitnesses ?? [];
expect(found?.implementation === "solana.org/system.token.transfer@1.0.0" && found?.inputs.to === bob.address, "the service finds the transfer in the stored check");
expect(found?.rentPayer === vault, "the multisig's vault pays the witness's rent");
expect(previewed.message.includes(`transfer 0.1 SOL from ${VAULT_LABEL} to ${bob.address}`), "the vote's message shows the transfer");

console.log("the bunker approves it");
const approved = await send(plan(vote("approve")));
console.log(`  text: ${approved.text}`);
expect(approved.text.includes(`approve Squads transaction ${index} of ${multisig}`), "the text names the transaction");
expect(approved.text.includes(refusesAfter), "the approval names the expiry of the stored checks");

console.log("the bunker executes it");
const bobBefore = await lamports(bob.address);
const executed = await send(plan(vote("execute")));
console.log(`  text: ${executed.text}`);
expect((await lamports(bob.address)) - bobBefore === SOL / 10n, "bob holds 0.1 SOL more");

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const PROGRAM_METADATA = "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S";
const IDL_SEED = Buffer.from("idl".padEnd(16, "\0"));
const DEPLOY = new URL("../programs/target/deploy/", import.meta.url).pathname;
const OLD_EXECUTABLE = readFileSync(`${DEPLOY}test_builder.so`);
const NEW_EXECUTABLE = readFileSync(`${DEPLOY}test_transfer_hook.so`);
const NEW_IDL = Buffer.from('{"name":"example","version":"0.2.0","instructions":[]}');

/// The address of `seeds` under `program`, from the Solana CLI.
function programAddress(program, ...seeds) {
  return JSON.parse(execFileSync("solana", ["find-program-derived-address", program, ...seeds, "--output", "json"], { encoding: "utf8" })).address;
}

/// The program metadata program's header for the program: a buffer or a metadata account, its
/// authority, mutable and canonical, the IDL seed, JSON in UTF-8, and the data's length.
function metadataData(discriminator, program, authority, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(data.length);

  return Buffer.concat([Buffer.from([discriminator]), program, authority, Buffer.from([1, 1]), IDL_SEED, Buffer.from([1, 0, 1, 0]), length, Buffer.alloc(5), data]);
}

/// A program whose upgrade authority is `authority`, a buffer of a new build, and the program's
/// canonical IDL with a buffer of a new IDL. `authority` holds both buffers.
async function placeRelease(authority) {
  const [program, buffer, idlBuffer] = ["program", "buffer", "idl-buffer"].map((name) => keypair(WALLETS, `release-${name}`).address);
  const padded = Buffer.concat([OLD_EXECUTABLE, Buffer.alloc(Math.max(0, NEW_EXECUTABLE.length - OLD_EXECUTABLE.length))]);
  await rpc("surfnet_writeProgram", [program, padded.toString("hex"), 0]);
  await rpc("surfnet_setProgramAuthority", [program, authority]);

  const key = (address) => Buffer.from(fromBase58(address));
  const bufferData = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), key(authority), NEW_EXECUTABLE]);
  await rpc("surfnet_setAccount", [buffer, { lamports: 20 * Number(SOL), data: bufferData.toString("hex"), owner: LOADER }]);

  const metadata = programAddress(PROGRAM_METADATA, `pubkey:${program}`, `hex:${IDL_SEED.toString("hex")}`);
  const oldIdl = metadataData(2, key(program), Buffer.alloc(32), Buffer.from('{"name":"example","version":"0.1.0"}'));
  await rpc("surfnet_setAccount", [metadata, { lamports: Number(SOL), data: oldIdl.toString("hex"), owner: PROGRAM_METADATA }]);
  const newIdl = metadataData(1, key(program), key(authority), NEW_IDL);
  await rpc("surfnet_setAccount", [idlBuffer, { lamports: Number(SOL), data: newIdl.toString("hex"), owner: PROGRAM_METADATA }]);

  // The loader refuses to upgrade a program in the slot that placed it.
  const placed = await rpc("getSlot", []);
  while ((await rpc("getSlot", [])) <= placed) await sleep(200);

  return { program, buffer, idlBuffer, metadata, programData: programAddress(LOADER, `pubkey:${program}`) };
}

/// The program runs the new build, and its IDL is the new IDL.
async function released({ programData, metadata }) {
  const data = async (address) => Buffer.from((await rpc("getAccountInfo", [address, { encoding: "base64" }])).value.data[0], "base64");
  const installed = (await data(programData)).subarray(45, 45 + NEW_EXECUTABLE.length);

  return installed.equals(NEW_EXECUTABLE) && (await data(metadata)).subarray(96).equals(NEW_IDL);
}

const releaseIntent = (release, authority) => ({
  interface: "solana.org/program.release@^1",
  implementation: "solana.org/bpf.program.release@^1",
  inputs: { authority, program: release.program, buffer: release.buffer, spill: authority, idlBuffer: release.idlBuffer },
});

console.log("the bunker proposes a release whose upgrade authority is the multisig's vault");
const throughVault = await placeRelease(vault);
const releaseIndex = ((await lastIndex(multisig)) + 1n).toString();
const releaseMember = { ...member, transactionIndex: releaseIndex };
const proposedRelease = await send(
  plan({
    interface: "solana.org/multisig.propose@^1",
    implementation: "solana.org/squads.v4.propose@^1",
    inputs: { ...releaseMember, transaction: releaseIntent(throughVault, vault) },
  }),
);
console.log(`  text: ${proposedRelease.text}`);
expect(proposedRelease.text.includes(`release: 1: upgrade program ${throughVault.program}`), "the text shows the release's steps");
expect(proposedRelease.text.includes(`the verify record of ${VAULT_LABEL}`), "the text names the vault by its label");

console.log("the bunker approves and executes the release");
const approvedRelease = await send(plan(vote("approve", releaseMember)));
console.log(`  text: ${approvedRelease.text}`);
expect(approvedRelease.text.includes(`, then 2: set the IDL of program ${throughVault.program}`), "the approval shows both steps");
await send(plan(vote("execute", releaseMember)));
expect(await released(throughVault), "the vault's program runs the new build, with the new IDL");

console.log("the treasury releases a program through POST /v1/intents");
const direct = await placeRelease(treasury.address);
let answer = await call(SERVICE, "/v1/intents", plan(releaseIntent(direct, treasury.address)));
expect(answer.next.kind === "sign" && answer.next.steps.length === 1, "one transaction holds the release");
expect(JSON.stringify(answer.next.steps[0].steps) === '["upgrade","idl"]', "the transaction packs both steps");
console.log(`  message: ${answer.next.steps[0].message}`);

for (let turn = 0; turn < 10 && answer.next.kind !== "done"; turn += 1) {
  const signatures = [];

  for (const step of answer.next.steps ?? []) {
    const sent = await call(WALLET, "/send", { message: step.transaction.messageBytes, intents: intentsOf(step) });
    await confirmed(sent.signature);
    signatures.push(sent.signature);
  }

  answer = await call(SERVICE, "/v1/intents/continue", { progress: answer.progress, signatures });
}

expect(answer.next.kind === "done", "the release is done after one transaction");
expect(await released(direct), "the program runs the new build, with the new IDL");

console.log("done");
process.exit(0);

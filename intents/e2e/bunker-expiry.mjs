// Wallet policy changes and time-based authorization on a local fork with Kora.
import { readFileSync } from "node:fs";
import { call, expect, rpcClient, SYSTEM, textSigner } from "./surfnet.mjs";

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const SERVICE = process.argv[3] ?? "http://127.0.0.1:8787";
const rpc = rpcClient(RPC);
const idl = JSON.parse(readFileSync(new URL("../programs/target/idl/bunker.json", import.meta.url), "utf8"));
const INVALID_WINDOW = `0x${idl.errors.find((error) => error.name === "InvalidWindow").code.toString(16)}`;
const owner = await textSigner();
const recipient = await textSigner();
const metadata = () => call(SERVICE, `/v1/bunker/${owner.address}`);
const bunker = await metadata();
await rpc("surfnet_setAccount", [bunker.vault, { lamports: 1_000_000_000 }]);
await rpc("surfnet_setAccount", [recipient.address, { lamports: 1_000_000 }]);
await call(SERVICE, "/v1/wallets", { type: "bunker", owner: owner.address,
  execution: { type: "relay", relay: "local-kora" } });
expect((await metadata()).maxMessageAgeSeconds === 300, "the default lifetime is five minutes");

const request = {
  spec: "sdp-intents@1.0", kind: "plan", wallet: { address: bunker.vault, type: "bunker" },
  execution: { type: "relay", relay: "local-kora" },
  intents: [{ interface: "solana.org/token.transfer@^1", implementation: "solana.org/system.token.transfer@^1",
    inputs: { from: bunker.vault, to: recipient.address, mint: SYSTEM, amount: "1000" } }],
};

async function refused(label, work, expected = null) {
  const error = await work().then(() => null, (error) => error);
  expect(error !== null, label);
  if (expected !== null) expect(error.message.includes(expected), "the onchain expiry policy rejects the message");
}

const settingsPath = `/v1/wallets/${bunker.vault}/settings`;
async function prepareSettings(maxMessageAgeSeconds) {
  return call(SERVICE, settingsPath, { kind: "prepare", maxMessageAgeSeconds,
    execution: { type: "relay", relay: "local-kora" } });
}

async function saveSettings(prepared, signer = owner) {
  const signature = await signer.signText(prepared.text);
  return call(SERVICE, settingsPath, { kind: "submit", authorization: prepared.authorization, signature });
}

async function transaction(source = request, age = 0) {
  const started = await call(SERVICE, "/v1/intents", source);
  const [step] = started.next.steps;
  const progress = structuredClone(started.progress);
  progress.execution = { type: "wallet" };
  const callData = progress.steps[step.name].text.call;
  if (age !== 0) {
    const instruction = callData.instructions.at(-1);
    const bytes = Buffer.from(instruction.data, "base64");
    const issuedAt = bytes.readBigUInt64LE(bytes.length - 8) - BigInt(age);
    bytes.writeBigUInt64LE(issuedAt, bytes.length - 8);
    instruction.data = bytes.toString("base64");
    const utc = new Date(Number(issuedAt) * 1000).toISOString().replace(".000Z", "Z");
    callData.text = callData.text.replace(/Valid from: [^\n]+/, `Valid from: ${utc}`);
  }
  const signature = await owner.signText(callData.text);
  const completed = await call(SERVICE, "/v1/intents/continue", { progress, signatures: [signature] });

  return completed.next.steps[0].transaction;
}

async function simulateDirect(transaction) {
  const apiKey = readFileSync(new URL("../target/playground/kora/api-key", import.meta.url), "utf8").trim();
  const wire = Buffer.concat([Buffer.from(transaction.messageBytes, "base64"), Buffer.alloc(64)]).toString("base64");
  const response = await fetch("http://127.0.0.1:18081", { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "signTransaction",
      params: { transaction: wire, signer_key: bunker.relay.feePayer } }) });
  const result = await response.json();
  if (result.error) throw new Error(result.error.message);

  return result.result;
}

await refused("a zero lifetime is refused", () => prepareSettings(0));
await refused("requests cannot exceed the default cap", () => call(SERVICE, "/v1/intents",
  { ...request, options: { validForSeconds: 86400 } }));
await refused("the program rejects a signed window above the cap without the gateway", async () =>
  simulateDirect(await transaction(request, 600)), INVALID_WINDOW);
await refused("the program rejects a signed start in the future", async () =>
  simulateDirect(await transaction(request, -30)), INVALID_WINDOW);
const pendingDefault = await transaction();
const day = await prepareSettings(86400);
expect(day.text.includes("86400 seconds") && day.text.includes(bunker.vault), "settings text binds the cap and vault");
await refused("another key cannot change the policy", () => textSigner().then((key) => saveSettings(day, key)));
const altered = structuredClone(day);
altered.authorization.maxMessageAgeSeconds = 3600;
await refused("the signature binds the requested policy", async () => call(SERVICE, settingsPath,
  { kind: "submit", authorization: altered.authorization, signature: await owner.signText(day.text) }));
await saveSettings(day);
expect((await metadata()).maxMessageAgeSeconds === 86400, "the owner sets a 24-hour maximum onchain");
await refused("a settings signature cannot replay", () => saveSettings(day));
await refused("a policy change invalidates pending messages onchain", () => simulateDirect(pendingDefault));

const aged = await transaction({ ...request, options: { validForSeconds: 85000 } }, 600);
await call(SERVICE, "/v1/bunker/relay", { messageBytes: aged.messageBytes });
expect(true, "a message issued ten minutes ago executes under the 24-hour policy");
const pendingDay = await transaction({ ...request, options: { validForSeconds: 86400 } });
await saveSettings(await prepareSettings(300));
expect((await metadata()).maxMessageAgeSeconds === 300, "the owner restores the five-minute cap");
await refused("a shorter policy rejects an old long-lived authorization onchain", () => simulateDirect(pendingDay));
const standard = await transaction();
await call(SERVICE, "/v1/bunker/relay", { messageBytes: standard.messageBytes });
console.log("The configurable expiry policy works with text signatures only.");

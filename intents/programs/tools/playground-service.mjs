// Kora uses a separate key. The local wallet cannot sign for it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
// biome-ignore lint/style/noRestrictedImports: The standalone intents scripts share the surfnet test helpers.
import { base58, keypair, rpcClient, SYSTEM } from "../../e2e/surfnet.mjs";

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const KORA = process.argv[3];
const LISTEN = process.argv[4] ?? "127.0.0.1:8787";
const ROOT = new URL("../..", import.meta.url).pathname;
const children = new Set();

function start(binary, args, options = {}) {
  const child = spawn(binary, args, { cwd: ROOT, stdio: "inherit", ...options });
  children.add(child);
  child.on("exit", () => children.delete(child));
  child.on("error", (error) => {
    console.error(error.message);
    cleanup();
    process.exitCode = 1;
  });

  return child;
}

function cleanup() {
  for (const child of children) child.kill("SIGTERM");
}

process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

async function waitForKora(child, apiKey, address) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null)
      throw new Error("Kora stopped. See target/playground/kora/kora.log");

    try {
      const response = await fetch("http://127.0.0.1:18081", {
        method: "POST",
        signal: AbortSignal.timeout(1000),
        headers: { "content-type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getPayerSigner", params: {} }),
      });
      const answer = await response.json();

      if (answer.result?.signer_address === address) return;
    } catch {
      /* The process can start before its listener. */
    }

    await sleep(100);
  }

  throw new Error("Kora did not start. See target/playground/kora/kora.log");
}

async function localRelay() {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(RPC).hostname)) {
    throw new Error("The Kora demo needs a local surfnet");
  }

  const folder = `${ROOT}/target/playground/kora/`;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const payer = keypair(folder, "relay", { keep: true });
  const keyPath = `${folder}api-key`;

  if (!existsSync(keyPath))
    writeFileSync(keyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

  const apiKey = readFileSync(keyPath, "utf8").trim();
  const rpc = rpcClient(RPC);
  await rpc("surfnet_setAccount", [payer.address, { lamports: 10_000_000_000 }]);
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: Just starts this local process outside Turbo.
  const mint = process.argv[5] ?? process.env.INTENTS_BUNKER_RELAY_MINT ?? SYSTEM;

  if (mint !== SYSTEM) {
    const account = (await rpc("getAccountInfo", [mint, { encoding: "base64" }])).value;
    if (!account) throw new Error("The fee mint does not exist on the surfnet");

    await rpc("surfnet_setTokenAccount", [
      payer.address,
      mint,
      { amount: 0, state: "initialized" },
      account.owner,
    ]);
  }

  const log = openSync(`${folder}kora.log`, "a", 0o600);
  const kora = start(
    KORA,
    [
      "--config",
      `${ROOT}/programs/tools/bunker-kora.toml`,
      "--rpc-url",
      RPC,
      "rpc",
      "start",
      "--port",
      "18081",
      "--signers-config",
      `${ROOT}/programs/tools/bunker-kora-signers.toml`,
    ],
    {
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        KORA_API_KEY: apiKey,
        INTENTS_KORA_PRIVATE_KEY: base58(JSON.parse(readFileSync(payer.path, "utf8"))),
      },
    }
  );

  await waitForKora(kora, apiKey, payer.address);
  console.log(`Local Kora fee payer: ${payer.address}; fee asset: ${mint}`);
  kora.on("exit", cleanup);

  return { apiKey, mint };
}

async function run() {
  const relay = KORA ? await localRelay() : null;
  const args = [
    "--rpc",
    RPC,
    "--listen",
    LISTEN,
    "--allow-tamper",
    "--prover",
    "http://127.0.0.1:3001",
    "--ring-indexer",
    "http://127.0.0.1:8784",
  ];

  if (relay) {
    args.push(
      "--bunker-kora",
      "http://127.0.0.1:18081",
      "--bunker-relay-mint",
      relay.mint,
      "--bunker-relay-fee",
      // biome-ignore lint/suspicious/noUndeclaredEnvVars: Just starts this local process outside Turbo.
      process.env.INTENTS_BUNKER_RELAY_FEE ?? "5000"
    );
  }

  const service = start(`${ROOT}/target/debug/sdp-intents-service`, args, {
    env: { ...process.env, ...(relay ? { INTENTS_KORA_API_KEY: relay.apiKey } : {}) },
  });
  service.on("exit", (code) => {
    cleanup();
    process.exitCode = code ?? 1;
  });
}

run().catch((error) => {
  cleanup();
  console.error(error.message);
  process.exitCode = 1;
});

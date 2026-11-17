// Prepares a local surfnet for `apps/intents-playground`: stable wallets in
// `target/playground/wallets`, funded with SOL, USDC, and USDT by cheatcodes, and the definitions
// published to the registry with the `authority` wallet. Each run keeps the wallets and tops them
// up, so the playground's addresses do not change.
//
//   node e2e/playground.mjs [rpc]

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

import { REGISTRY, TOKEN_PROGRAM, USDC, USDT, cli, keypair, rpcClient } from "./surfnet.mjs";

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const PRIVATE_EARN = "7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t";
const BUNKER_SETUP = new URL("../target/debug/bunker-setup", import.meta.url).pathname;
const WALLETS = new URL("../target/playground/wallets/", import.meta.url).pathname;
const rpc = rpcClient(RPC);

mkdirSync(WALLETS, { recursive: true });

const authority = keypair(WALLETS, "authority", { keep: true });
const wallets = ["treasury", "alice", "bob"].map((name) => ({ name, ...keypair(WALLETS, name, { keep: true }) }));

for (const { address } of [authority, ...wallets]) {
  await rpc("surfnet_setAccount", [address, { lamports: 100_000_000_000 }]);
}

for (const { address } of wallets.slice(0, 2)) {
  await rpc("surfnet_setTokenAccount", [address, USDC, { amount: 1_000_000_000 }, TOKEN_PROGRAM]);
  await rpc("surfnet_setTokenAccount", [address, USDT, { amount: 1_000_000_000 }, TOKEN_PROGRAM]);
}

// The receiving wallet of the stand-in provider, which `test-provider-deposit` pins.
await rpc("surfnet_setTokenAccount", ["ProviderWa11et11111111111111111111111111111", USDC, { amount: 0 }, TOKEN_PROGRAM]);

const registry = ["--rpc", RPC, "--keypair", authority.path];

// The `authority` wallet is the registry's upgrade authority and its admin, so it admits
// `solana.org`. `init-registry` changes nothing when the config exists.
await rpc("surfnet_setProgramAuthority", [REGISTRY, authority.address]);
cli("init-registry", ...registry, "--admin", authority.address);

if (!cli("plan", ...registry).includes("holds every definition")) {
  cli("apply", ...registry);
}

console.log("the registry holds every definition");

// The ring program's ring and its user tree, which bunker owners register in for private spends.
// The `authority` wallet is the program's upgrade authority, which creates the ring.
await rpc("surfnet_setProgramAuthority", [PRIVATE_EARN, authority.address]);
execFileSync(BUNKER_SETUP, ["--rpc", RPC, "--keypair", authority.path], { stdio: "inherit" });
wallets.forEach(({ name, address }) => console.log(`  ${name.padEnd(9)} ${address}`));
console.log("\nnow run the Jupiter wrapper, the stand-in provider, and the service:");
console.log("  node adapters/jupiter.mjs");
console.log(`  cargo run -p sdp-intents-test-provider -- ${RPC}`);
console.log(`  cargo run -p sdp-intents-local-wallet -- --rpc ${RPC} --wallets ${WALLETS} --ring-indexer http://127.0.0.1:8784`);
console.log(`  cargo run -p sdp-intents-service -- --rpc ${RPC} --allow-tamper --prover http://127.0.0.1:3001 --ring-indexer http://127.0.0.1:8784`);

// Prepares a local surfnet for `apps/intents-playground`: stable wallets in
// `target/playground/wallets`, funded with SOL, USDC, and USDT by cheatcodes, and the definitions
// published to the registry with the `authority` wallet. Each run keeps the wallets and tops them
// up, so the playground's addresses do not change.
//
//   node e2e/playground.mjs [rpc]

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

import { PROVIDER_WALLET, TOKEN_PROGRAM, USDC, USDT, keypair, publishDefinitions, rpcClient } from "./surfnet.mjs";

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

await rpc("surfnet_setTokenAccount", [PROVIDER_WALLET, USDC, { amount: 0 }, TOKEN_PROGRAM]);

// The `authority` wallet is the registry's admin, so it admits `solana.org`.
await publishDefinitions(rpc, RPC, authority);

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

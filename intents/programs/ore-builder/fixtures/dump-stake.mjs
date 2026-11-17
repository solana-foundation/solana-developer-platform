// Writes the fixtures of the ORE Stake tests from mainnet: the accounts that a deposit reads, at
// one slot. Run it from this directory:
//
//   node dump-stake.mjs [rpc]
//
// The tests read `stake-accounts.json`. One `getMultipleAccounts` call reads the accounts, so the
// clock and the vesting schedule are of one slot. ORE Stake vests its yield by the clock, and it
// fails on a clock before the last vest.
//
// `stake.so` is the ORE Stake mainnet program. It stays out of git, and `just fetch-programs` in
// `intents` fetches it.

import { writeFileSync } from "node:fs";

const RPC = process.argv[2] ?? "https://api.mainnet-beta.solana.com";

const ADDRESSES = [
  "SysvarC1ock11111111111111111111111111111111",
  "oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp",
  "F3ajpARUkbMnYsrbAmgnsjyp991DVbGYRzfaVXy1Dfvu",
  "8dPF5obsJxPsZeecAFqJbSWPEw9FkR1XGyRSJbry8B21",
  "BHnZihpszx6e9rmN2ZQkABBUhwQ1AFYUUpjY6yrVzz3h",
];

const response = await fetch(RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getMultipleAccounts",
    params: [ADDRESSES, { encoding: "base64", commitment: "confirmed" }],
  }),
});
const { result, error } = await response.json();

if (error) throw new Error(`getMultipleAccounts: ${JSON.stringify(error)}`);

const missing = ADDRESSES.filter((_, index) => result.value[index] === null);

if (missing.length > 0) throw new Error(`no account at ${missing.join(", ")}`);

const fixture = ADDRESSES.map((pubkey, index) => {
  const { lamports, data, owner, executable, space } = result.value[index];

  return { pubkey, account: { lamports, data, owner, executable, space } };
});

writeFileSync("stake-accounts.json", `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${fixture.length} accounts at slot ${result.context.slot}`);

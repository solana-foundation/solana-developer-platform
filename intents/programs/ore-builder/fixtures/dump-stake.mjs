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

import { rpcClient } from "../../../e2e/surfnet.mjs";
import { fixtureEntry, MAINNET_RPC, requireAccounts, writeFixture } from "../../tools/mainnet-fixtures.mjs";

const rpc = rpcClient(process.argv[2] ?? MAINNET_RPC);

const ADDRESSES = [
  "SysvarC1ock11111111111111111111111111111111",
  "oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp",
  "F3ajpARUkbMnYsrbAmgnsjyp991DVbGYRzfaVXy1Dfvu",
  "8dPF5obsJxPsZeecAFqJbSWPEw9FkR1XGyRSJbry8B21",
  "BHnZihpszx6e9rmN2ZQkABBUhwQ1AFYUUpjY6yrVzz3h",
];

const result = await rpc("getMultipleAccounts", [ADDRESSES, { encoding: "base64", commitment: "confirmed" }]);
requireAccounts(ADDRESSES, result.value);

const fixture = ADDRESSES.map((pubkey, index) => fixtureEntry(pubkey, result.value[index]));

writeFixture("stake-accounts.json", fixture);
console.log(`wrote ${fixture.length} accounts at slot ${result.context.slot}`);

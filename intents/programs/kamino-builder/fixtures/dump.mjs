// Writes the fixtures of the kamino-builder tests from mainnet: the kvault and klend programs, and
// the accounts of one vault at one slot. Run it from this directory:
//
//   node dump.mjs [vault] [rpc]
//
// The tests read `accounts.json`, `kvault.so`, and `klend.so`. Every account except the programs is
// read in one `getMultipleAccounts` call, so the accounts and the clock are of one slot.
//
// `kvault.so` and `klend.so` are the Kamino mainnet programs, under Kamino's licenses. They stay out
// of git, and `just fetch-programs` in `intents` fetches them. After a new dump, pin
// their new hashes in `intents/programs/tools/fixture-programs.json`.

import { base58, fromBase58, rpcClient } from "../../../e2e/surfnet.mjs";
import { findProgramAddress } from "../../tools/anchor-idl.mjs";
import { address, fixtureEntry, MAINNET_RPC, mainnetReader, writeFixture } from "../../tools/mainnet-fixtures.mjs";

const VAULT = process.argv[2] ?? "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E";
const { accounts, program } = mainnetReader(rpcClient(process.argv[3] ?? MAINNET_RPC));

const KVAULT = "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd";
const KLEND = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const DEFAULT_ADDRESS = "11111111111111111111111111111111";

// The offsets in the account data, the 8-byte discriminator included.
const VAULT_TOKEN_MINT = 80;
const VAULT_TOKEN_VAULT = 120;
const VAULT_SHARES_MINT = 184;
const VAULT_ALLOCATIONS = 312;
const ALLOCATION_LEN = 2160;
const MAX_RESERVES = 25;
const RESERVE_LENDING_MARKET = 32;
const RESERVE_LIQUIDITY_SUPPLY = 160;
const RESERVE_COLLATERAL_MINT = 2560;

const [vault] = await accounts([VAULT]);
const allocations = Array.from({ length: MAX_RESERVES }, (_, index) => VAULT_ALLOCATIONS + index * ALLOCATION_LEN)
  .map((offset) => ({ reserve: address(vault.bytes, offset), ctokenVault: address(vault.bytes, offset + 32) }))
  .filter((allocation) => allocation.reserve !== DEFAULT_ADDRESS);
const reserves = await accounts(allocations.map((allocation) => allocation.reserve));

const addresses = [
  ...new Set([
    CLOCK,
    VAULT,
    address(vault.bytes, VAULT_TOKEN_MINT),
    address(vault.bytes, VAULT_TOKEN_VAULT),
    address(vault.bytes, VAULT_SHARES_MINT),
    base58(findProgramAddress([Buffer.from("global_config")], fromBase58(KVAULT))),
    ...allocations.flatMap((allocation) => [allocation.reserve, allocation.ctokenVault]),
    ...reserves.flatMap((reserve) => [
      address(reserve.bytes, RESERVE_LENDING_MARKET),
      address(reserve.bytes, RESERVE_LIQUIDITY_SUPPLY),
      address(reserve.bytes, RESERVE_COLLATERAL_MINT),
    ]),
  ]),
];
const fetched = await accounts(addresses);
const fixture = addresses
  .map((pubkey, index) => ({ pubkey, account: fetched[index] }))
  .filter((entry) => entry.account !== null)
  .map(({ pubkey, account }) => fixtureEntry(pubkey, account));

writeFixture("accounts.json", fixture);
await program(KVAULT, "kvault.so");
await program(KLEND, "klend.so");
console.log(`wrote ${fixture.length} accounts of ${VAULT}`);

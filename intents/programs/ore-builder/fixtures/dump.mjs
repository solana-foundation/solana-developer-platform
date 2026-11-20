// Writes the fixtures of the ore-builder tests from mainnet: the ORE program, and the board with
// its accounts at one slot. Run it from this directory:
//
//   node dump.mjs [rpc]
//
// The tests read `accounts.json` and `ore.so`. The accounts are read in one `getMultipleAccounts`
// call, so the board, its rounds, and the clock are of one slot. The previous round lets a test
// give a miner a checkpoint to make.
//
// `ore.so` is the ORE mainnet program, under ORE's license. It stays out of git, and
// `just fetch-programs` in `intents` fetches it. After a new dump, pin its new hash in
// `intents/programs/tools/fixture-programs.json`.

import { base58, fromBase58, rpcClient } from "../../../e2e/surfnet.mjs";
import { findProgramAddress } from "../../tools/anchor-idl.mjs";
import { fixtureEntry, MAINNET_RPC, mainnetReader, requireAccounts, writeFixture } from "../../tools/mainnet-fixtures.mjs";

const { accounts, program } = mainnetReader(rpcClient(process.argv[2] ?? MAINNET_RPC));

const ORE = "oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const BOARD = "BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi";
const CONFIG = "9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy";
const TREASURY = "45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG";
const ENTROPY_VAR = "BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E";

// The offset of the round id in the board, the 8-byte discriminator included.
const BOARD_ROUND_ID = 8;

function roundAddress(id) {
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(id);
  return base58(findProgramAddress([Buffer.from("round"), seed], fromBase58(ORE)));
}

const [board] = await accounts([BOARD]);
const roundId = board.bytes.readBigUInt64LE(BOARD_ROUND_ID);
const addresses = [CLOCK, BOARD, CONFIG, TREASURY, ENTROPY_VAR, roundAddress(roundId), roundAddress(roundId - 1n)];
const fetched = await accounts(addresses);
requireAccounts(addresses, fetched);

const fixture = addresses.map((pubkey, index) => fixtureEntry(pubkey, fetched[index]));

writeFixture("accounts.json", fixture);
await program(ORE, "ore.so");
console.log(`wrote the board of round ${roundId} and ${fixture.length} accounts`);

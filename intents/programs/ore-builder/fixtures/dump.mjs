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

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const RPC = process.argv[2] ?? "https://api.mainnet-beta.solana.com";

const ORE = "oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const BOARD = "BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi";
const CONFIG = "9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy";
const TREASURY = "45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG";
const ENTROPY_VAR = "BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E";

// The offset of the round id in the board, the 8-byte discriminator included.
const BOARD_ROUND_ID = 8;
const PROGRAM_DATA_HEADER = 45;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encode(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = "";
  while (value > 0n) {
    text = ALPHABET[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = `1${text}`;
  }
  return text;
}

function decode(text) {
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt(ALPHABET.indexOf(char));
  const bytes = [];
  while (value > 0n) {
    bytes.unshift(Number(value % 256n));
    value /= 256n;
  }
  for (const char of text) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

// Ed25519: a PDA is a SHA-256 that does not decode to a curve point.
const P = 2n ** 255n - 19n;
const D = (-121665n * inverse(121666n)) % P;

function power(base, exponent) {
  let result = 1n;
  let square = ((base % P) + P) % P;
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) result = (result * square) % P;
    square = (square * square) % P;
  }
  return result;
}

function inverse(value) {
  return power(value, P - 2n);
}

function onCurve(bytes) {
  const copy = Buffer.from(bytes);
  copy[31] &= 0x7f;
  const y = BigInt(`0x${Buffer.from(copy).reverse().toString("hex")}`);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const x2 = (((y2 - 1n + P) % P) * inverse((D * y2 + 1n) % P)) % P;
  return x2 === 0n || power(x2, (P - 1n) / 2n) === 1n;
}

function findProgramAddress(seeds, program) {
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash("sha256")
      .update(Buffer.concat([...seeds, Buffer.from([bump]), decode(program), Buffer.from("ProgramDerivedAddress")]))
      .digest();
    if (!onCurve(hash)) return encode(hash);
  }
  throw new Error("no program address");
}

async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function accounts(addresses) {
  const result = await rpc("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
  return result.value.map((account) => account && { ...account, bytes: Buffer.from(account.data[0], "base64") });
}

const address = (bytes, offset) => encode(bytes.subarray(offset, offset + 32));

// Program data is larger than the ELF, and the rest is zeros. The ELF ends with its section headers.
function elf(bytes) {
  const sectionHeaders = Number(bytes.readBigUInt64LE(0x28));
  const sectionHeaderLen = bytes.readUInt16LE(0x3a);
  const sectionHeaderCount = bytes.readUInt16LE(0x3c);
  return bytes.subarray(0, sectionHeaders + sectionHeaderLen * sectionHeaderCount);
}

async function program(id, file) {
  const [account] = await accounts([id]);
  const [programData] = await accounts([address(account.bytes, 4)]);
  writeFileSync(file, elf(programData.bytes.subarray(PROGRAM_DATA_HEADER)));
}

function roundAddress(id) {
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(id);
  return findProgramAddress([Buffer.from("round"), seed], ORE);
}

const [board] = await accounts([BOARD]);
const roundId = board.bytes.readBigUInt64LE(BOARD_ROUND_ID);
const addresses = [CLOCK, BOARD, CONFIG, TREASURY, ENTROPY_VAR, roundAddress(roundId), roundAddress(roundId - 1n)];
const fetched = await accounts(addresses);
const missing = addresses.filter((_, index) => fetched[index] === null);
if (missing.length > 0) throw new Error(`no account at ${missing.join(", ")}`);

const fixture = addresses.map((pubkey, index) => ({
  pubkey,
  account: {
    lamports: fetched[index].lamports,
    data: fetched[index].data,
    owner: fetched[index].owner,
    executable: fetched[index].executable,
    space: fetched[index].space,
  },
}));

writeFileSync("accounts.json", `${JSON.stringify(fixture, null, 1)}\n`);
await program(ORE, "ore.so");
console.log(`wrote the board of round ${roundId} and ${fixture.length} accounts`);

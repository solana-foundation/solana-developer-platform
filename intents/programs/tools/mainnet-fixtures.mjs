// Reads mainnet accounts and programs into the fixtures of the builder tests. A fixture entry has
// the shape of a `getMultipleAccounts` entry, which `load_fixture_accounts` of
// `sdp-intents-program-testing` reads.

import { writeFileSync } from "node:fs";

import { base58 } from "../../e2e/surfnet.mjs";

export const MAINNET_RPC = "https://api.mainnet-beta.solana.com";

// The loader's program data: a `u32` variant, the deploy slot, and an optional authority.
const PROGRAM_DATA_HEADER = 45;

export const address = (bytes, offset) => base58(bytes.subarray(offset, offset + 32));

// `rpc` is an `rpcClient` of `e2e/surfnet.mjs`.
export function mainnetReader(rpc) {
  async function accounts(addresses) {
    const result = await rpc("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
    return result.value.map((account) => account && { ...account, bytes: Buffer.from(account.data[0], "base64") });
  }

  async function program(id, file) {
    const [account] = await accounts([id]);
    const [programData] = await accounts([address(account.bytes, 4)]);
    writeFileSync(file, elf(programData.bytes.subarray(PROGRAM_DATA_HEADER)));
  }

  return { accounts, program };
}

// Program data is larger than the ELF, and the rest is zeros. The ELF ends with its section headers.
export function elf(bytes) {
  const sectionHeaders = Number(bytes.readBigUInt64LE(0x28));
  const sectionHeaderLen = bytes.readUInt16LE(0x3a);
  const sectionHeaderCount = bytes.readUInt16LE(0x3c);
  return bytes.subarray(0, sectionHeaders + sectionHeaderLen * sectionHeaderCount);
}

export function requireAccounts(addresses, fetched) {
  const missing = addresses.filter((_, index) => fetched[index] === null);
  if (missing.length > 0) throw new Error(`no account at ${missing.join(", ")}`);
}

export function fixtureEntry(pubkey, { lamports, data, owner, executable, space }) {
  return { pubkey, account: { lamports, data, owner, executable, space } };
}

export function writeFixture(file, entries) {
  writeFileSync(file, `${JSON.stringify(entries, null, 1)}\n`);
}

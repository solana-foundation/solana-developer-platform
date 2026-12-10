#!/usr/bin/env -S tsx
/**
 * Generate the secrets a local SDP API needs in .env.local:
 *   - CUSTODY_PRIVATE_KEY    (Solana 64-byte keypair, base58-encoded)
 *   - CUSTODY_ENCRYPTION_KEY (256-bit AES key, base64-encoded)
 *
 * Setting CUSTODY_PRIVATE_KEY turns the local signer on: every project's local
 * wallet is this keypair's address and signs with it (32B seed + 32B public
 * key, base58).
 * The encryption key is required by EncryptionService for storing
 * provider-managed wallet secrets when connecting custody providers
 * through the dashboard.
 *
 * Usage:
 *   pnpm --filter @sdp/api keygen:local
 *   pnpm --filter @sdp/api keygen:local --quiet   # private key only, for piping
 */
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { getBase58Decoder } from "@solana/kit";

function jwkBytes(key: KeyObject, field: "d" | "x"): Buffer {
  const value = key.export({ format: "jwk" })[field];
  if (value === undefined) throw new Error(`Ed25519 JWK export has no "${field}"`);
  return Buffer.from(value, "base64url");
}

const base58 = getBase58Decoder();
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const seed = jwkBytes(privateKey, "d");
const publicKeyBytes = jwkBytes(publicKey, "x");
if (seed.length !== 32 || publicKeyBytes.length !== 32) {
  throw new Error(
    `Unexpected Ed25519 key sizes: seed=${seed.length} public=${publicKeyBytes.length}`
  );
}
// A Solana secret key is the 32-byte seed followed by the 32-byte public key.
const keypair = {
  publicKey: base58.decode(publicKeyBytes),
  privateKey: base58.decode(Buffer.concat([seed, publicKeyBytes])),
};
const encryptionKey = randomBytes(32).toString("base64");

const quiet = process.argv.includes("--quiet");

if (quiet) {
  process.stdout.write(keypair.privateKey);
} else {
  console.log(`PUBLIC_KEY=${keypair.publicKey}`);
  console.log(`CUSTODY_PRIVATE_KEY=${keypair.privateKey}`);
  console.log(`CUSTODY_ENCRYPTION_KEY=${encryptionKey}`);
}

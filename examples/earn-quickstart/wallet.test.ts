import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  writeKeyPairSigner,
} from "@solana/kit";
import { openWallet } from "./wallet.ts";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

test("signs the exact transaction and leaves the sponsor's signature empty", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "earn-quickstart-"));
  t.after(() => rm(folder, { recursive: true }));
  const owner = await generateKeyPairSigner(true);
  await writeKeyPairSigner(owner, join(folder, "wallet.json"));
  const sponsor = await generateKeyPairSigner();
  const unsigned = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(sponsor.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash(SYSTEM_PROGRAM), lastValidBlockHeight: 1n },
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: SYSTEM_PROGRAM,
            accounts: [{ address: owner.address, role: AccountRole.READONLY_SIGNER }],
          },
          message
        )
    )
  );

  const wallet = await openWallet(join(folder, "wallet.json"));
  assert.equal(wallet.address, owner.address);
  const signed = getTransactionDecoder().decode(
    getBase64Encoder().encode(await wallet.sign(getBase64EncodedWireTransaction(unsigned)))
  );

  assert.deepEqual(signed.messageBytes, unsigned.messageBytes);
  assert.equal(signed.signatures[sponsor.address], null);
  const signature = signed.signatures[owner.address];
  assert.ok(signature);
  assert.ok(await verifySignature(owner.keyPair.publicKey, signature, signed.messageBytes));
});

test("refuses a file that isn't one key pair", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "earn-quickstart-"));
  t.after(() => rm(folder, { recursive: true }));
  const file = join(folder, "wallet.json");
  for (const contents of [{ secret: "key" }, "key", 64, [1, 2, 3], Array(64).fill(7)]) {
    await writeFile(file, JSON.stringify(contents));
    await assert.rejects(openWallet(file), JSON.stringify(contents));
  }
});

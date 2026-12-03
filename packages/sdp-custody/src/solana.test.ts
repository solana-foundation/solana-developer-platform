import { generateKeyPair, getAddressFromPublicKey, signBytes } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { isSignatureOver } from "#/solana";

const signer = await generateKeyPair();
const signerAddress = await getAddressFromPublicKey(signer.publicKey);
const otherAddress = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
const message = new Uint8Array([1, 2, 3, 4]);
const signature = await signBytes(signer.privateKey, message);

describe("isSignatureOver", () => {
  it("accepts the signer's signature over exactly the named bytes", async () => {
    await expect(isSignatureOver(signerAddress, signature, message)).resolves.toBe(true);
  });

  it.each([
    ["other bytes", signerAddress, new Uint8Array([1, 2, 3, 5])],
    ["another address", otherAddress, message],
  ] as const)("refuses the signature checked against %s", async (_label, address, bytes) => {
    await expect(isSignatureOver(address, signature, bytes)).resolves.toBe(false);
  });

  it("checks a view shorter than its buffer against the view's bytes only", async () => {
    const backing = new Uint8Array([...message, 9, 9, 9]);
    const view = backing.subarray(0, message.length);

    await expect(isSignatureOver(signerAddress, signature, view)).resolves.toBe(true);
    await expect(
      isSignatureOver(signerAddress, await signBytes(signer.privateKey, backing), view)
    ).resolves.toBe(false);
  });
});

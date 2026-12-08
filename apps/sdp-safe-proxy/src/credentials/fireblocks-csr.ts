import { createPublicKey, generateKeyPair, type KeyObject, sign } from "node:crypto";
import { promisify } from "node:util";

const generateRsaKeyPair = promisify(generateKeyPair);

const PEM_LINE_LENGTH = 64;

function der(tag: number, content: Buffer): Buffer {
  const size = content.length;
  if (size < 128) return Buffer.concat([Buffer.from([tag, size]), content]);
  let hex = size.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = Buffer.from(hex, "hex");
  return Buffer.concat([Buffer.from([tag, 0x80 | bytes.length]), bytes, content]);
}

function pemLines(bytes: Buffer): string {
  const base64 = bytes.toString("base64");
  const lines: string[] = [];
  for (let start = 0; start < base64.length; start += PEM_LINE_LENGTH) {
    lines.push(base64.slice(start, start + PEM_LINE_LENGTH));
  }
  return lines.join("\n");
}

/** A fresh RSA-4096 key and its PKCS#10 (RFC 2986) request. The key never leaves Safe Proxy. */
export async function generateFireblocksCsr(keyId: string): Promise<{
  csrPem: string;
  privateKeyPem: string;
}> {
  const { privateKey }: { privateKey: KeyObject } = await generateRsaKeyPair("rsa", {
    modulusLength: 4096,
    publicExponent: 0x10001,
  });
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  // Subject CN is an opaque generated identifier, never user-provided ASN.1 or personal data.
  const subject = der(
    0x30,
    der(
      0x31,
      der(
        0x30,
        Buffer.concat([
          Buffer.from("0603550403", "hex"),
          der(0x0c, Buffer.from(`SDP Fireblocks ${keyId}`)),
        ])
      )
    )
  );
  const info = der(
    0x30,
    Buffer.concat([Buffer.from("020100", "hex"), subject, publicKey, Buffer.from("a000", "hex")])
  );
  // sha256WithRSAEncryption OID, NULL parameters; BIT STRING starts with zero unused bits.
  const csr = der(
    0x30,
    Buffer.concat([
      info,
      // biome-ignore lint/security/noSecrets: DER algorithm identifier for SHA256 with RSA, not key material.
      Buffer.from("300d06092a864886f70d01010b0500", "hex"),
      der(0x03, Buffer.concat([Buffer.from([0]), sign("RSA-SHA256", info, privateKey)])),
    ])
  );
  return {
    csrPem: `-----BEGIN CERTIFICATE REQUEST-----\n${pemLines(csr)}\n-----END CERTIFICATE REQUEST-----\n`,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

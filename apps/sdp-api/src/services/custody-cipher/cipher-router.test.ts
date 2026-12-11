import { describe, expect, it } from "vitest";
import { createEncryptionService } from "@/services/encryption.service";
import { fakeEnvelopeKms, TEST_LEGACY_CUSTODY_KEY } from "@/test/helpers/custody-cipher";
import { CustodyCipherRouter } from "./cipher-router";
import { KmsEnvelopeCipher } from "./envelope-cipher";

function router(activeScheme: "legacy" | "v2") {
  return new CustodyCipherRouter({
    legacyKey: TEST_LEGACY_CUSTODY_KEY,
    envelope: new KmsEnvelopeCipher({ kms: fakeEnvelopeKms() }),
    activeScheme,
  });
}

describe("CustodyCipherRouter", () => {
  it("decrypts legacy ciphertext when the active scheme is v2", async () => {
    const legacyCiphertext = (
      await createEncryptionService(TEST_LEGACY_CUSTODY_KEY).encrypt("org1", "secret")
    ).ciphertext;

    expect(await router("v2").decrypt("org1", legacyCiphertext)).toBe("secret");
  });

  it("decrypts v2 ciphertext when the active scheme is legacy", async () => {
    const v2Ciphertext = await router("v2").encrypt("org1", "secret");

    expect(await router("legacy").decrypt("org1", v2Ciphertext)).toBe("secret");
  });

  it("encrypts with v2 when active, and round-trips it", async () => {
    const ciphertext = await router("v2").encrypt("org1", "secret");

    expect(ciphertext.startsWith("v2.")).toBe(true);
    expect(await router("v2").decrypt("org1", ciphertext)).toBe("secret");
  });

  it("encrypts with the legacy key when legacy is active, and round-trips it", async () => {
    const ciphertext = await router("legacy").encrypt("org1", "secret");

    expect(ciphertext.startsWith("v2.")).toBe(false);
    expect(ciphertext).not.toContain("secret");
    expect(await createEncryptionService(TEST_LEGACY_CUSTODY_KEY).decrypt("org1", ciphertext)).toBe(
      "secret"
    );
  });

  it.each(["legacy", "v2"] as const)(
    "refuses to decrypt one organization's %s ciphertext for another",
    async (activeScheme) => {
      const ciphertext = await router(activeScheme).encrypt("org1", "secret");

      await expect(router(activeScheme).decrypt("org2", ciphertext)).rejects.toThrow();
    }
  );
});

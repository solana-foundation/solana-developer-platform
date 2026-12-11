import { describe, expect, it } from "vitest";
import { hashApiKey } from "./api-key-hash";

describe("hashApiKey", () => {
  // Known answer, computed independently (HMAC-SHA-256, key "pepper"): the
  // stored hash the gateway must also compute for a key's secret.
  it("hashes a secret with HMAC-SHA-256 under the pepper", async () => {
    expect(await hashApiKey("LocalDevelopmentKeyNeverUseOutsideLocal0001", "pepper")).toBe(
      "8af4c3c5dcd0eeceea8bcb530b90839c6cb14aeb77747fe2bd115b80f1e33535"
    );
  });

  // HOO-2219: no unpeppered SHA-256 fallback on the key path.
  it.each([undefined, "", "   "])("refuses to hash without a pepper (%j)", async (pepper) => {
    await expect(hashApiKey("LocalDevelopmentKeyNeverUseOutsideLocal0001", pepper)).rejects.toThrow(
      "API_KEY_PEPPER is required to hash API keys"
    );
  });
});

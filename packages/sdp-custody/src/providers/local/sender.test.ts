import { inspect } from "node:util";
import { assert, describe, expect, it } from "vitest";
import { createLocalSender } from "#/providers/local/sender";
import { SigningError } from "#/signing";

describe("createLocalSender", () => {
  it("refuses a key that is not Base58 without repeating the key", async () => {
    const key = "l0cal-key-not-base58";

    const thrown = await createLocalSender(key).then(
      () => {
        throw new Error("The key was accepted");
      },
      (error: unknown) => error
    );

    assert.instanceOf(thrown, SigningError);
    expect(thrown.code).toBe("PROVIDER_NOT_CONFIGURED");
    expect(inspect(thrown, { depth: null })).not.toContain(key);
  });
});

import { ProviderCallError } from "@sdp/custody/outcome";
import { aroundEach, describe, expect, it } from "vitest";
import {
  custodyClient,
  proposalsOf,
  throwApiError,
  transfersOf,
} from "@/services/custody/signing/admitted-signer";
import { signingTimedOut } from "@/services/custody/signing/sign-with-wallet";
import { isCustodySigningDeadline } from "@/services/custody/signing/signing-timeout";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";

aroundEach((runTest) => inSandboxScope(runTest));

describe("custody client handlers", () => {
  it.each([
    ["transfers", transfersOf],
    ["proposals", proposalsOf],
  ] as const)(
    "refuses %s for a provider that offers none as PROVIDER_NOT_CONFIGURED",
    async (_handlers, handlersOf) => {
      const client = await custodyClient({
        env,
        access: { provider: "privy", credential: { mode: "managed" } },
        custodyMode: "byok",
        admit: async () => {},
      });

      expect(() => handlersOf(client)).toThrow(
        expect.objectContaining({ name: "SigningError", code: "PROVIDER_NOT_CONFIGURED" })
      );
    }
  );
});

describe("custody signing failures", () => {
  const caught = (run: () => never): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected a throw");
  };

  it("keeps the signing deadline when the provider call it cut off answers no_answer", () => {
    const batch = new AbortController();
    batch.abort(signingTimedOut(1000));
    const cutOff = new ProviderCallError("fireblocks", "wallet.sign", { kind: "no_answer" }, null, {
      cause: batch.signal.reason,
    });
    const error = caught(() => throwApiError(cutOff, batch.signal));
    expect(error).toBe(batch.signal.reason);
    expect(isCustodySigningDeadline(error)).toBe(true);
    expect(error).toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("answers a provider that did not answer one request as a provider failure", () => {
    const error = caught(() =>
      throwApiError(
        new ProviderCallError("fireblocks", "wallet.sign", { kind: "no_answer" }, null),
        new AbortController().signal
      )
    );
    expect(error).toMatchObject({ name: "SigningError", code: "NETWORK_ERROR" });
    expect(isCustodySigningDeadline(error)).toBe(false);
  });
});

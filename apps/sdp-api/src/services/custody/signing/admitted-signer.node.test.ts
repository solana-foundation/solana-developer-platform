import { aroundEach, describe, expect, it } from "vitest";
import {
  custodyClient,
  proposalsOf,
  transfersOf,
} from "@/services/custody/signing/admitted-signer";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";

aroundEach((runTest) => inSandboxScope(runTest));

describe("custody client handlers", () => {
  it.each([
    ["transfers", transfersOf],
    ["proposals", proposalsOf],
  ] as const)(
    "refuses %s for a provider that offers none as PROVIDER_NOT_CONFIGURED",
    async (_handlers, handlersOf) => {
      const client = await custodyClient({
        credential: { provider: "privy", appId: "privy-app", appSecret: "privy-secret" },
        custodyMode: "byok",
        admit: async () => {},
      });

      expect(() => handlersOf(client)).toThrow(
        expect.objectContaining({ name: "SigningError", code: "PROVIDER_NOT_CONFIGURED" })
      );
    }
  );
});

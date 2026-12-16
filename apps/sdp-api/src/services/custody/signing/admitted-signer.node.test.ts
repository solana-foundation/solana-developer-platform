import { aroundEach, describe, expect, it } from "vitest";
import {
  custodyClient,
  proposalsOf,
  transfersOf,
} from "@/services/custody/signing/admitted-signer";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { generateTestLocalCustodyKey } from "@/test/helpers/local-custody-key";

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
        access: {
          provider: "local",
          privateKeyBase58: (await generateTestLocalCustodyKey()).privateKeyBase58,
        },
        custodyMode: "managed",
        admit: async () => {},
      });

      expect(() => handlersOf(client)).toThrow(
        expect.objectContaining({ name: "SigningError", code: "PROVIDER_NOT_CONFIGURED" })
      );
    }
  );
});

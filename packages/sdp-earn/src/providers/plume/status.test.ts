import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { plumeMintStatusSchema, plumeRedeemStatusSchema, plumeRequest } from "./api";

afterEach(() => mock.restoreAll());

for (const { direction, path, schema, status } of [
  {
    direction: "mint",
    path: "/solana/mint-status/source",
    schema: plumeMintStatusSchema,
    status: {
      solanaSignature: "source",
      solanaWallet: "owner",
      steps: { solanaMint: { signature: "destination" } },
    },
  },
  {
    direction: "redeem",
    path: "/solana/redeem-status/source",
    schema: plumeRedeemStatusSchema,
    status: {
      solanaBurnSignature: "source",
      solanaWallet: "owner",
      steps: { solanaClaim: { signature: "destination" } },
    },
  },
]) {
  describe(`Plume ${direction} settlement status`, () => {
    for (const { label, error, recoveryRequired } of [
      { label: "no error", error: null, recoveryRequired: false },
      {
        label: "nullable error members",
        error: { code: null, message: null },
        recoveryRequired: false,
      },
      {
        label: "error code without a message",
        error: { code: "RELAY_FAILED", message: null },
        recoveryRequired: true,
      },
      {
        label: "populated error",
        error: { code: "RELAY_FAILED", message: "Relay needs recovery" },
        recoveryRequired: true,
      },
    ]) {
      it(`accepts ${label} without losing delivery identity`, async () => {
        mock.method(globalThis, "fetch", async () => Response.json({ data: { ...status, error } }));
        assert.deepEqual(await plumeRequest(path, schema), {
          sourceSignature: "source",
          owner: "owner",
          destinationSignature: "destination",
          recoveryRequired,
        });
      });
    }
  });
}

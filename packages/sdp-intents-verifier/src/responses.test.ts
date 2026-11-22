import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { Verifier, VerifyError } from "#/index";
import {
  parseBunker,
  parseLanded,
  parseOwnerMessages,
  parseRpcResponse,
  parseStep,
} from "#/responses";
import { getMultipleAccounts } from "#/rpc";

test("the rebuilt module preserves its exports and the public verifier API", async () => {
  const bytes = await readFile(new URL("../wasm/verifier.wasm", import.meta.url));
  const module = await WebAssembly.compile(bytes);
  const exports = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const required = ["memory", "input", "verify", "landed", "bunker", "owner_messages", "output"];
  assert.ok(required.every((name) => exports.includes(name)));

  const verifier = await Verifier.load(bytes);
  const owner = "11111111111111111111111111111111";
  const addresses = verifier.bunker(owner);
  assert.notEqual(addresses.bunker, addresses.vault);
  assert.ok(verifier.ownerMessages(owner).derivation.length > 0);
});

test("typed responses accept valid values and preserve verifier errors", () => {
  const verified = { message: "transfer", intents: [], unverified: [0] };
  assert.deepEqual(parseStep({ verified }), { verified });
  assert.deepEqual(parseStep({ fetch: ["account"] }), { fetch: ["account"] });
  assert.deepEqual(parseLanded({ intents: [{ outputs: { amount: "1" }, absent: {} }] }), [
    { outputs: { amount: "1" }, absent: {} },
  ]);
  assert.deepEqual(parseBunker({ bunker: "bunker", vault: "vault" }), {
    bunker: "bunker",
    vault: "vault",
  });
  assert.deepEqual(parseOwnerMessages({ derivation: "bytes" }), { derivation: "bytes" });
  assert.throws(
    () => parseStep({ error: { code: "doesNotVerify", message: "refused" } }),
    (error: unknown) => error instanceof VerifyError && error.code === "doesNotVerify"
  );

  assert.throws(() => parseStep({ verified: { ...verified, unverified: [-1] } }), VerifyError);
  assert.throws(
    () => parseStep({ verified: { ...verified, intents: [{ verify: 0 }] } }),
    VerifyError
  );
  assert.throws(() => parseLanded({ intents: [{ outputs: [], absent: {} }] }), VerifyError);
  assert.throws(() => parseBunker({ bunker: "bunker", vault: 1 }), VerifyError);
  assert.throws(() => parseOwnerMessages({ derivation: "bytes", spend: false }), VerifyError);
});

test("RPC parsing refuses malformed account data", () => {
  const account = { owner: "owner", lamports: 1, data: ["AA==", "base64"] };
  assert.deepEqual(parseRpcResponse({ result: { value: [account, null] } }, 200), {
    kind: "accounts",
    accounts: [account, null],
  });

  assert.throws(
    () => parseRpcResponse({ result: { value: [{ ...account, lamports: "1" }] } }, 200),
    VerifyError
  );
  assert.throws(
    () => parseRpcResponse({ result: { value: [{ ...account, data: ["AA==", "base58"] }] } }, 200),
    VerifyError
  );
  assert.throws(() => parseRpcResponse({ result: { value: [{}] } }, 200), VerifyError);
});

test("RPC batches preserve the account order across the 100-address limit", async () => {
  const originalFetch = globalThis.fetch;
  const batches: string[][] = [];
  globalThis.fetch = async (_input, init) => {
    assert.equal(typeof init?.body, "string");
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(typeof body === "object" && body !== null && "params" in body);
    assert.ok(Array.isArray(body.params) && Array.isArray(body.params[0]));
    const addresses: string[] = body.params[0].map((entry: unknown) => {
      assert.equal(typeof entry, "string");

      return String(entry);
    });
    batches.push(addresses);

    return Response.json({
      result: {
        value: addresses.map((owner) => ({ owner, lamports: 1, data: ["AA==", "base64"] })),
      },
    });
  };

  try {
    const addresses = Array.from({ length: 101 }, (_, index) => `account-${index}`);
    const accounts = await getMultipleAccounts("http://rpc.invalid", addresses);
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [100, 1]
    );
    assert.deepEqual(
      accounts.map((account) => account?.owner),
      addresses
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

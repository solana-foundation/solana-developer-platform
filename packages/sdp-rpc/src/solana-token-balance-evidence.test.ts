import assert from "node:assert/strict";
import test from "node:test";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import { runInClusterScope } from "./scope";
import { type FetchedTransaction, tokenBalanceEvidence } from "./solana";

const mint = wellKnownMint("USDC", "mainnet-beta");
assert.ok(mint);
const match = { mint, owner: "receiver" };
const balance = {
  accountIndex: 0,
  mint,
  owner: match.owner,
  amount: "9007199254740993",
  decimals: 6,
};
const receipt: FetchedTransaction = {
  signature: "receipt",
  slot: 1n,
  executionResultKnown: true,
  tokenBalancesKnown: true,
  err: null,
  accountKeys: ["receiver-account", "second-account"],
  instructions: [],
  preBalances: [1n, 1n],
  postBalances: [1n, 1n],
  preTokenBalances: [balance],
  postTokenBalances: [{ ...balance, amount: "9007199254741000" }],
};

test("requires a cluster scope before validating token decimals", () => {
  assert.throws(() => tokenBalanceEvidence(receipt, match), { code: "CLUSTER_SCOPE_MISSING" });
});

test("checks the same mint address against each environment's own decimals", () => {
  const mint = wellKnownMint("USDS", "mainnet-beta");
  assert.ok(mint);
  const pre = { ...balance, mint, decimals: 9 };
  const tx = {
    ...receipt,
    preTokenBalances: [pre],
    postTokenBalances: [{ ...pre, amount: "9007199254740994" }],
  };
  const evidence = () => tokenBalanceEvidence(tx, { ...match, mint });
  // This address is an unrelated mint on devnet.
  assert.deepEqual(runInClusterScope({ projectId: null, environment: "sandbox" }, evidence), {
    delta: { baseUnits: 1n, decimals: 9 },
  });
  assert.deepEqual(runInClusterScope({ projectId: null, environment: "production" }, evidence), {
    reason: "token_metadata_inconsistent",
  });
});

function observe(tx: FetchedTransaction, identity = match) {
  return runInClusterScope({ projectId: null, environment: "production" }, () =>
    tokenBalanceEvidence(tx, identity)
  );
}

test("sums exact atoms across an existing and a closed account", () => {
  const tx = {
    ...receipt,
    preTokenBalances: [balance, { ...balance, accountIndex: 1, amount: "4" }],
    postBalances: [1n, 0n],
  };
  assert.deepEqual(observe(tx), { delta: { baseUnits: 3n, decimals: 6 } });
  assert.deepEqual(observe({ ...tx, postBalances: [1n, 1n] }), {
    reason: "token_metadata_missing",
  });
});

for (const programId of Object.values(SPL_TOKEN_PROGRAMS)) {
  test(`counts a prefunded account initialized by ${programId}`, () => {
    const initialize = {
      programId,
      accounts: [],
      parsedType: "initializeAccount3",
      info: { account: "receiver-account", mint, owner: match.owner },
    };
    const tx = { ...receipt, preTokenBalances: [], instructions: [initialize] };
    assert.deepEqual(observe(tx), {
      delta: { baseUnits: 9007199254741000n, decimals: 6 },
    });
    const reopened = {
      ...tx,
      instructions: [{ ...initialize, parsedType: "closeAccount" }, initialize],
    };
    assert.deepEqual(observe(reopened), {
      reason: "token_metadata_missing",
    });
    for (const invalid of [
      { ...initialize, parsedType: "createIdempotent" },
      { ...initialize, programId: "unrelated" },
      { ...initialize, info: { ...initialize.info, account: "second-account" } },
    ]) {
      assert.deepEqual(observe({ ...tx, instructions: [invalid] }), {
        reason: "token_metadata_missing",
      });
    }
  });
}

for (const changes of [
  { preTokenBalances: [balance, balance] },
  { postTokenBalances: [{ ...balance, accountIndex: 2 }] },
  { postTokenBalances: [{ ...balance, amount: "-1" }] },
  { preTokenBalances: [{ ...balance, amount: "1.2" }] },
  { preTokenBalances: [{ ...balance, amount: "18446744073709551616" }] },
  { preTokenBalances: [{ ...balance, decimals: 7 }] },
  {
    preTokenBalances: [{ ...balance, decimals: 9 }],
    postTokenBalances: [{ ...balance, decimals: 9 }],
  },
]) {
  test(`rejects malformed or contradictory balances ${JSON.stringify(changes)}`, () => {
    assert.deepEqual(observe({ ...receipt, ...changes }), {
      reason: "token_metadata_inconsistent",
    });
  });
}

test("checks an uncatalogued mint's scale across all accounts", () => {
  const mint = "share-mint";
  const pre = { ...balance, mint, decimals: 9 };
  const tx = {
    ...receipt,
    preTokenBalances: [pre],
    postTokenBalances: [{ ...pre, amount: "9007199254740994" }],
  };
  assert.deepEqual(observe(tx, { ...match, mint }), {
    delta: { baseUnits: 1n, decimals: 9 },
  });
  tx.postTokenBalances.push({ ...pre, accountIndex: 1, decimals: 6 });
  assert.deepEqual(observe(tx, { ...match, mint }), {
    reason: "token_metadata_inconsistent",
  });
});

for (const identity of [{ mint: "unrelated" }, { owner: "unrelated" }]) {
  test(`rejects a changed account identity ${JSON.stringify(identity)}`, () => {
    const tx = { ...receipt, preTokenBalances: [{ ...balance, ...identity }] };
    assert.deepEqual(observe(tx), { reason: "token_identity_changed" });
  });
}

test("distinguishes missing metadata, missing ownership and a complete receipt without a credit", () => {
  assert.deepEqual(observe({ ...receipt, tokenBalancesKnown: false }), {
    reason: "token_metadata_missing",
  });
  assert.deepEqual(observe({ ...receipt, postTokenBalances: [{ ...balance, owner: null }] }), {
    reason: "token_owner_missing",
  });
  assert.deepEqual(observe({ ...receipt, preTokenBalances: [], postTokenBalances: [] }), {
    delta: null,
  });
});

test("only a newly created account starts at zero when its pre-balance is absent", () => {
  const tx = { ...receipt, preTokenBalances: [] };
  assert.deepEqual(observe(tx), { reason: "token_metadata_missing" });
  assert.deepEqual(observe({ ...tx, preBalances: [0n, 1n] }), {
    delta: { baseUnits: 9007199254741000n, decimals: 6 },
  });
});

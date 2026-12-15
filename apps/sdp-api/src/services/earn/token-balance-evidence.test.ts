import { runInClusterScope } from "@sdp/rpc/scope";
import type { FetchedTransaction } from "@sdp/rpc/solana";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import { aroundEach, describe, expect, it } from "vitest";
import { required } from "@/test/helpers/required";
import { earnTokenBalanceEvidence } from "./token-balance-evidence";

const mint = required(wellKnownMint("USDC", "mainnet-beta"));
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

it("requires a cluster scope before validating token decimals", () => {
  expect(() => earnTokenBalanceEvidence(receipt, match)).toThrow(
    expect.objectContaining({ code: "CLUSTER_SCOPE_MISSING" })
  );
});

it("checks the same mint address against each environment's own decimals", () => {
  const mint = required(wellKnownMint("USDS", "mainnet-beta"));
  const pre = { ...balance, mint, decimals: 9 };
  const tx = {
    ...receipt,
    preTokenBalances: [pre],
    postTokenBalances: [{ ...pre, amount: "9007199254740994" }],
  };
  const evidence = () => earnTokenBalanceEvidence(tx, { ...match, mint });
  // This address is an unrelated mint on devnet.
  expect(runInClusterScope({ projectId: null, environment: "sandbox" }, evidence)).toEqual({
    delta: { baseUnits: 1n, decimals: 9 },
  });
  expect(runInClusterScope({ projectId: null, environment: "production" }, evidence)).toEqual({
    reason: "token_metadata_inconsistent",
  });
});

describe("Earn token evidence", () => {
  aroundEach((run) => runInClusterScope({ projectId: null, environment: "production" }, run));

  it("sums exact atoms across an existing and a closed account", () => {
    const tx = {
      ...receipt,
      preTokenBalances: [balance, { ...balance, accountIndex: 1, amount: "4" }],
      postBalances: [1n, 0n],
    };
    expect(earnTokenBalanceEvidence(tx, match)).toEqual({ delta: { baseUnits: 3n, decimals: 6 } });
    expect(earnTokenBalanceEvidence({ ...tx, postBalances: [1n, 1n] }, match)).toEqual({
      reason: "token_metadata_missing",
    });
  });

  it.each(Object.values(SPL_TOKEN_PROGRAMS))(
    "counts a prefunded account initialized by %s",
    (programId) => {
      const initialize = {
        programId,
        accounts: [],
        parsedType: "initializeAccount3",
        info: { account: "receiver-account", mint, owner: match.owner },
      };
      const tx = { ...receipt, preTokenBalances: [], instructions: [initialize] };
      expect(earnTokenBalanceEvidence(tx, match)).toEqual({
        delta: { baseUnits: 9007199254741000n, decimals: 6 },
      });
      const reopened = {
        ...tx,
        instructions: [{ ...initialize, parsedType: "closeAccount" }, initialize],
      };
      expect(earnTokenBalanceEvidence(reopened, match)).toEqual({
        reason: "token_metadata_missing",
      });
      for (const invalid of [
        { ...initialize, parsedType: "createIdempotent" },
        { ...initialize, programId: "unrelated" },
        { ...initialize, info: { ...initialize.info, account: "second-account" } },
      ]) {
        expect(earnTokenBalanceEvidence({ ...tx, instructions: [invalid] }, match)).toEqual({
          reason: "token_metadata_missing",
        });
      }
    }
  );

  it.each([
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
  ])("rejects malformed or contradictory balances %j", (changes) => {
    expect(earnTokenBalanceEvidence({ ...receipt, ...changes }, match)).toEqual({
      reason: "token_metadata_inconsistent",
    });
  });

  it("checks an uncatalogued mint's scale across all accounts", () => {
    const mint = "share-mint";
    const pre = { ...balance, mint, decimals: 9 };
    const tx = {
      ...receipt,
      preTokenBalances: [pre],
      postTokenBalances: [{ ...pre, amount: "9007199254740994" }],
    };
    expect(earnTokenBalanceEvidence(tx, { ...match, mint })).toEqual({
      delta: { baseUnits: 1n, decimals: 9 },
    });
    tx.postTokenBalances.push({ ...pre, accountIndex: 1, decimals: 6 });
    expect(earnTokenBalanceEvidence(tx, { ...match, mint })).toEqual({
      reason: "token_metadata_inconsistent",
    });
  });

  it.each([{ mint: "unrelated" }, { owner: "unrelated" }])(
    "rejects a changed account identity %j",
    (identity) => {
      const tx = { ...receipt, preTokenBalances: [{ ...balance, ...identity }] };
      expect(earnTokenBalanceEvidence(tx, match)).toEqual({ reason: "token_identity_changed" });
    }
  );
});

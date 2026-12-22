import { runInClusterScope } from "@sdp/rpc/scope";
import { type FetchedTransaction, singleTokenBalanceBefore } from "@sdp/rpc/solana";
import { expect, it } from "vitest";
import { shareBalanceBefore } from "./share-balance-before";

it("uses only a proven single-account balance with the expected share delta", () => {
  runInClusterScope({ projectId: null, environment: "sandbox" }, () => {
    const token = {
      accountIndex: 0,
      owner: "owner",
      mint: "share",
      decimals: 6,
      amount: "200000000",
    };
    const tx: FetchedTransaction = {
      executionResultKnown: true,
      signature: "verified",
      slot: 10n,
      err: null,
      instructions: [],
      tokenBalancesKnown: true,
      accountKeys: ["account", "other"],
      preTokenBalances: [token],
      postTokenBalances: [{ ...token, amount: "100000000" }],
    };
    const before = (provider: string, units = "100") =>
      shareBalanceBefore(tx, provider, "owner", "share", "withdrawal", units);
    for (const provider of ["hastra", "jupiter_lend", "veda"]) expect(before(provider)).toBe("200");
    expect(before("kamino")).toBeUndefined();
    expect(before("veda", "99")).toBeUndefined();
    tx.postTokenBalances = [{ ...token, amount: "300000000" }];
    expect(shareBalanceBefore(tx, "veda", "owner", "share", "deposit", "100")).toBe("200");
    tx.preTokenBalances.push({ ...token, accountIndex: 1 });
    tx.postTokenBalances.push({ ...token, accountIndex: 1 });
    expect(shareBalanceBefore(tx, "veda", "owner", "share", "deposit", "100")).toBeUndefined();
  });
});

it("requires one identifiable pre-balance at the expected scale even for a delegation", () => {
  const match = { owner: "owner", mint: "share" };
  const row = { ...match, amount: "1000", decimals: 6, accountIndex: 0 };
  const before = (rows: FetchedTransaction["preTokenBalances"]) =>
    singleTokenBalanceBefore(rows, match, 6);
  expect(before([row])).toBe("1000");
  expect(before([])).toBeUndefined();
  expect(before([row, { ...row, accountIndex: 1 }])).toBeUndefined();
  expect(before([row, { ...row, owner: null }])).toBeUndefined();
  expect(before([{ ...row, decimals: 9 }])).toBeUndefined();
  expect(before([{ ...row, amount: "18446744073709551616" }])).toBeUndefined();
  expect(before([{ ...row, amount: "-1" }])).toBeUndefined();
});

import { runInClusterScope } from "@sdp/rpc/scope";
import type { FetchedTransaction } from "@sdp/rpc/solana";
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

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { describe, expect, it } from "vitest";
import { buildHoldingsRows, HOLDINGS_PAGE_SIZE, holdingsPage } from "./holdings-rows";

function balance(overrides: Partial<CustodyWalletTokenBalance>): CustodyWalletTokenBalance {
  return {
    token: "USDC",
    mint: "mint-usdc",
    amount: "1000000",
    uiAmount: "1",
    decimals: 6,
    ...overrides,
  };
}

describe("buildHoldingsRows", () => {
  it("lists every holding, unlike the home card which caps at four", () => {
    const balances = Array.from({ length: 12 }, (_, index) =>
      balance({ mint: `mint-${index}`, token: `TK${index}`, usdValue: index + 1 })
    );

    expect(buildHoldingsRows(balances)).toHaveLength(12);
  });

  it("ranks priced holdings above unpriced ones", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "atd", token: "ATD", uiAmount: "25000" }),
      balance({ mint: "sol", token: "SOL", usdValue: 149.11 }),
    ]);

    expect(rows.map((row) => row.token)).toEqual(["SOL", "ATD"]);
  });

  it("orders priced holdings by value, largest first", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "a", token: "A", usdValue: 5 }),
      balance({ mint: "b", token: "B", usdValue: 50 }),
      balance({ mint: "c", token: "C", usdValue: 20 }),
    ]);

    expect(rows.map((row) => row.token)).toEqual(["B", "C", "A"]);
  });

  it("orders unpriced holdings by amount, largest first", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "a", token: "A", uiAmount: "5" }),
      balance({ mint: "b", token: "B", uiAmount: "500" }),
    ]);

    expect(rows.map((row) => row.token)).toEqual(["B", "A"]);
  });

  it("drops spent token accounts that report a zero amount", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "spent", token: "SPENT", uiAmount: "0" }),
      balance({ mint: "held", token: "HELD", uiAmount: "3" }),
    ]);

    expect(rows.map((row) => row.token)).toEqual(["HELD"]);
  });

  it("computes each priced holding's share of the priced total", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "a", token: "A", usdValue: 75 }),
      balance({ mint: "b", token: "B", usdValue: 25 }),
    ]);

    expect(rows.map((row) => row.sharePercent)).toEqual([75, 25]);
  });

  it("gives unpriced holdings no share rather than a misleading zero-width one", () => {
    const rows = buildHoldingsRows([
      balance({ mint: "a", token: "A", usdValue: 100 }),
      balance({ mint: "atd", token: "ATD", uiAmount: "25000" }),
    ]);

    expect(rows[1]).toMatchObject({ token: "ATD", sharePercent: null, usdValue: null });
  });

  it("lists a mint once, summing its balances exactly", () => {
    const share = "F74v5TQDeAQB2rmS1dm6YTzPvaJ9pemd8aYVXaF9pcJs";
    const rows = buildHoldingsRows([
      balance({ mint: share, token: share, amount: "1100000", uiAmount: "1.1" }),
      balance({ mint: share, token: "Steakhouse USDC", amount: "2200000", uiAmount: "2.2" }),
    ]);

    expect(rows).toEqual([
      {
        mint: share,
        token: "Steakhouse USDC",
        uiAmount: "3.3",
        usdValue: null,
        sharePercent: null,
      },
    ]);
  });

  it("prices a merged mint only while every part is priced", () => {
    const priced = buildHoldingsRows([
      balance({ usdValue: 1 }),
      balance({ uiAmount: "2", usdPrice: 1 }),
    ]);
    const partial = buildHoldingsRows([balance({ usdValue: 1 }), balance({ uiAmount: "2" })]);

    expect(priced).toMatchObject([{ uiAmount: "3", usdValue: 3, sharePercent: 100 }]);
    expect(partial).toMatchObject([{ uiAmount: "3", usdValue: null, sharePercent: null }]);
  });

  it("returns nothing for an organization holding nothing", () => {
    expect(buildHoldingsRows([])).toEqual([]);
  });
});

describe("holdingsPage", () => {
  const rows = buildHoldingsRows(
    Array.from({ length: HOLDINGS_PAGE_SIZE + 5 }, (_, index) =>
      balance({ mint: `mint-${index}`, token: `TK${index}`, usdValue: 1000 - index })
    )
  );

  it("holds a page of rows and counts every page", () => {
    const first = holdingsPage(rows, 1);
    const second = holdingsPage(rows, 2);

    expect(first).toMatchObject({ page: 1, pageCount: 2 });
    expect(first.rows).toHaveLength(HOLDINGS_PAGE_SIZE);
    expect(second.rows.map((row) => row.token)).toEqual(["TK20", "TK21", "TK22", "TK23", "TK24"]);
  });

  it("clamps a page past the last, as after holdings shrink", () => {
    expect(holdingsPage(rows, 9)).toMatchObject({ page: 2, pageCount: 2 });
    expect(holdingsPage(rows.slice(0, 3), 2)).toMatchObject({ page: 1, pageCount: 1 });
  });
});

import type { EarnCustomerView } from "@sdp/types/earn-core";
import { describe, expect, it } from "vitest";
import {
  testCustomerPosition,
  testCustomerRecord,
  testCustomersSummary,
  testEarnCustomer,
  testStrategyCount,
} from "@/test/earn-customers";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { customerStrategyRows, customerWalletRow } from "./earn-customers-data";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const EURC = requiredWellKnownMint("EURC", "mainnet-beta");

describe("customerWalletRow", () => {
  it("adds up what the wallet holds mint by mint and counts its open positions", () => {
    const row = customerWalletRow(
      testEarnCustomer({
        positions: [
          testCustomerPosition({ providerReference: "core", tokenValue: "5.91" }),
          testCustomerPosition({ providerReference: "euro", tokenMint: EURC, tokenValue: "2" }),
          testCustomerPosition({ providerReference: "plus", tokenValue: "7.13" }),
        ],
        history: [testCustomerRecord({ providerReference: "exited" })],
      }),
      "all"
    );

    expect(row.positionCount).toBe(3);
    expect(row.holding).toEqual([
      { tokenMint: USDC, value: "13.04" },
      { tokenMint: EURC, value: "2" },
    ]);
  });

  it("leaves the value unread, not short, while one position could not be read", () => {
    const row = customerWalletRow(
      testEarnCustomer({
        positions: [
          testCustomerPosition({ providerReference: "core", tokenValue: "5.91" }),
          testCustomerPosition({ providerReference: "plus", tokenValue: undefined }),
        ],
      }),
      "active"
    );

    expect(row.holding).toBeUndefined();
    expect(row.positionCount).toBe(2);
  });

  it.each([
    { view: "active", names: ["Core USDC", "Pending exit"] },
    { view: "closed", names: ["Core USDC", "Pending exit", "Exited"] },
    { view: "all", names: ["Core USDC", "Pending exit", "Exited"] },
  ] as const)("names the strategies that put a wallet in $view, each once", ({ view, names }) => {
    const row = customerWalletRow(
      testEarnCustomer({
        positions: [testCustomerPosition()],
        history: [
          testCustomerRecord({ pending: true }),
          testCustomerRecord({ providerReference: "a", label: "Pending exit", pending: true }),
          testCustomerRecord({ providerReference: "b", label: "Exited" }),
        ],
      }),
      view
    );

    expect(row.strategies.map(({ name }) => name)).toEqual(names);
  });
});

describe("customerStrategyRows", () => {
  const exited = testStrategyCount({ ref: "exited", label: "Exited", walletCount: 4 });
  const core = testStrategyCount({ ref: "core", label: "Core USDC", walletCount: 2 });
  const summary = testCustomersSummary(
    [{ ref: "core", label: "Core USDC", value: "7", walletCount: 9, positionCount: 3 }],
    {
      active: { strategies: [exited, core] },
      closed: { strategies: [exited, { ...core, walletCount: 1 }] },
      all: { strategies: [exited, core] },
    }
  );
  const rowsIn = (view: EarnCustomerView) =>
    customerStrategyRows(summary, view).map(({ name, walletCount, positionCount, holding }) => ({
      name,
      walletCount,
      positionCount,
      holding,
    }));

  it.each(["active", "all"] as const)(
    "joins live holdings with the wallets %s counts, and holds nothing where none is live",
    (view) => {
      expect(rowsIn(view)).toEqual([
        {
          name: "Core USDC",
          walletCount: 2,
          positionCount: 3,
          holding: [{ tokenMint: USDC, value: "7" }],
        },
        { name: "Exited", walletCount: 4, positionCount: 0, holding: [] },
      ]);
    }
  );

  it("lists only what closed wallets held in Closed, leaving live holdings out", () => {
    expect(rowsIn("closed")).toEqual([
      { name: "Exited", walletCount: 4, positionCount: 0, holding: [] },
      { name: "Core USDC", walletCount: 1, positionCount: 0, holding: [] },
    ]);
  });

  it("lists the largest dollar holding first, then other currencies, and unread last", () => {
    const rows = customerStrategyRows(
      testCustomersSummary([
        { ref: "unread", label: "Unread" },
        { ref: "small-euro", label: "Small euro", tokenMint: EURC, value: "50" },
        { ref: "small", label: "Small", value: "9" },
        { ref: "euro", label: "Euro", tokenMint: EURC, value: "100" },
        { ref: "large", label: "Large", value: "10" },
      ]),
      "active"
    );

    expect(rows.map(({ name }) => name)).toEqual([
      "Large",
      "Small",
      "Euro",
      "Small euro",
      "Unread",
    ]);
  });
});

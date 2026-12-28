import { describe, expect, it } from "vitest";
import { testCustomersSummary, testStrategyCount } from "@/test/earn-customers";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { customerStrategyRows } from "./earn-customers-data";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const EURC = requiredWellKnownMint("EURC", "mainnet-beta");

describe("customerStrategyRows", () => {
  const exited = testStrategyCount({ ref: "exited", label: "Exited", walletCount: 4 });
  const core = testStrategyCount({ ref: "core", label: "Core USDC", walletCount: 2 });
  const summary = testCustomersSummary(
    [{ ref: "core", label: "Core USDC", value: "7", walletCount: 9, positionCount: 3 }],
    { closed: { strategies: [exited, core] }, all: { strategies: [exited, core] } }
  );
  const exitedRow = { name: "Exited", walletCount: 4, positionCount: 0, holding: [] };

  it.each([
    {
      view: "all",
      rows: [
        {
          name: "Core USDC",
          walletCount: 2,
          positionCount: 3,
          holding: [{ tokenMint: USDC, value: "7" }],
        },
        exitedRow,
      ],
    },
    {
      view: "closed",
      rows: [exitedRow, { name: "Core USDC", walletCount: 2, positionCount: 0, holding: [] }],
    },
  ] as const)("counts $view's own wallets, with live holdings only where it has them", (row) => {
    expect(customerStrategyRows(summary, row.view)).toEqual(
      row.rows.map((expected) => expect.objectContaining(expected))
    );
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

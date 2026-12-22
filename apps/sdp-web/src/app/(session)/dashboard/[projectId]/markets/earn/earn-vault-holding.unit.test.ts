import { describe, expect, it } from "vitest";
import {
  earnVaultHoldingValue,
  earnVaultWalletValue,
  totalEarnVaultHoldings,
} from "./earn-vault-holding";

const intermediate = { tokenValue: "5" };

describe("one position's value", () => {
  it("adds what is pending to what the wallet holds, its par intermediate included", () => {
    const position = {
      tokenValue: "20",
      parIntermediate: intermediate,
      pendingExit: { tokenValue: "100" },
    };
    expect(earnVaultWalletValue(position)).toBe("25");
    expect(earnVaultHoldingValue(position)).toBe("125");
    expect(earnVaultHoldingValue({ ...position, pendingExit: null })).toBe("25");
  });

  it("is unknown while a pending amount is, though the wallet's part was read", () => {
    const position = { tokenValue: "20", pendingExit: {} };
    expect(earnVaultWalletValue(position)).toBe("20");
    expect(earnVaultHoldingValue(position)).toBeUndefined();
  });
});

describe("totalEarnVaultHoldings", () => {
  it("totals every position, and holding nothing as zero", () => {
    expect(
      totalEarnVaultHoldings([
        { tokenValue: "20" },
        { tokenValue: "0", pendingExit: { tokenValue: "100" } },
      ])
    ).toEqual({ kind: "known", value: "120" });
    expect(totalEarnVaultHoldings([])).toEqual({ kind: "known", value: "0" });
  });

  it("says a balance went unread before it says a payout is awaited", () => {
    const awaiting = { tokenValue: "20", pendingExit: {} };
    expect(totalEarnVaultHoldings([{ tokenValue: "20" }, awaiting])).toEqual({
      kind: "awaitsPayout",
    });
    expect(totalEarnVaultHoldings([awaiting, { tokenValue: undefined }])).toEqual({
      kind: "unread",
    });
  });
});

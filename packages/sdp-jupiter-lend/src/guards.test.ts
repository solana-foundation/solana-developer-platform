import { getLiquidityProgramId } from "@jup-ag/lend/earn";
import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import { JUPITER_LEND_EARN_PROGRAM_IDS } from "@sdp/types/jupiter-lend-programs";
import { describe, expect, it } from "vitest";
import { assertJupiterLendPlanPrograms, permittedJupiterLendPrograms } from "./guards";

function plan(programAddress: string): EarnVaultTransactionPlan {
  return {
    cluster: "mainnet-beta",
    instructions: [{ programAddress, accounts: [], data: "" }],
    lookupTables: [],
    assetIdentity: { depositTokenMint: "asset", shareMint: "share" },
  };
}

describe("Jupiter Lend output allowlist", () => {
  it("declares only ATA on devnet because the Earn program is mainnet-only", () => {
    expect([...permittedJupiterLendPrograms("devnet")]).toEqual([
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    ]);
  });

  it("rejects a top-level Liquidity instruction even when Kora permits its CPI", () => {
    expect(() =>
      assertJupiterLendPlanPrograms(plan(getLiquidityProgramId("main").toBase58()))
    ).toThrow(/unexpected program/);
  });

  it("accepts the official mainnet Earn program and rejects an unexpected program", () => {
    // The guard's allowlist derives from this same table, so feeding the table
    // entry back through it could never fail on its own. Pin the entry to the
    // on-chain program address (the kamino-programs pin pattern): a table edit
    // — or a re-point at another cluster's entry — fails here instead of
    // silently filtering against a program the pinned SDK integration never
    // admitted.
    expect(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]).toBe(
      "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9"
    );
    expect(
      assertJupiterLendPlanPrograms(plan(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]))
    ).toBeTruthy();
    expect(() => assertJupiterLendPlanPrograms(plan("11111111111111111111111111111111"))).toThrow(
      /unexpected program/
    );
  });
});

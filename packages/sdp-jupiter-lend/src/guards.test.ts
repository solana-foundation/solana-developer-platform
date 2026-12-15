import { getLiquidityProgramId } from "@jup-ag/lend/earn";
import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_LIQUIDITY_PROGRAM_IDS,
} from "@sdp/types/jupiter-lend-programs";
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
    expect(
      assertJupiterLendPlanPrograms(plan(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]))
    ).toBeTruthy();
    expect(() => assertJupiterLendPlanPrograms(plan("11111111111111111111111111111111"))).toThrow(
      /unexpected program/
    );
  });

  it("pins the program tables to the SDK's own ids and the on-chain literals", () => {
    // Every plan, guard and fixture derives its program address from these two
    // tables, so an edit moving an entry sailed through the suite green while
    // the allowlist admitted a program that is not Jupiter's. Pin each entry
    // twice — to the literal verified in the pinned SDK's own PROGRAM_IDS
    // (0.4.0, `dist/shared/lend.Ce_TNXL0.mjs`) and, for Liquidity, to the id
    // the SDK hands out at runtime — so a table edit fails here until it is
    // re-verified.
    expect(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]).toBe(
      "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9"
    );
    expect(JUPITER_LEND_LIQUIDITY_PROGRAM_IDS["mainnet-beta"]).toBe(
      "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC"
    );
    expect(getLiquidityProgramId("main").toBase58()).toBe(
      JUPITER_LEND_LIQUIDITY_PROGRAM_IDS["mainnet-beta"]
    );
    // Devnet stays closed until the SDK admits devnet markets (see the
    // tables' header) — reopening it is a decision, not a default.
    expect(JUPITER_LEND_EARN_PROGRAM_IDS.devnet).toBeUndefined();
    expect(JUPITER_LEND_LIQUIDITY_PROGRAM_IDS.devnet).toBeUndefined();
  });
});

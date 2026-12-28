import {
  KAMINO_DEVNET_KVAULT_PROGRAM_ID,
  KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT,
  KAMINO_KVAULT_PROGRAM_IDS,
  KAMINO_SLOT_DURATION_MS,
} from "@sdp/types/kamino-programs";
import { describe, expect, it } from "vitest";
import { foreignKvaultProgramId, kaminoClusterConfig, kaminoProgramAllowlist } from "./programs";

describe("kaminoClusterConfig", () => {
  it("binds each cluster to its OWN kvault program", () => {
    expect(String(kaminoClusterConfig("devnet").kvaultProgramId)).toBe(
      KAMINO_KVAULT_PROGRAM_IDS.devnet
    );
    expect(String(kaminoClusterConfig("mainnet-beta").kvaultProgramId)).toBe(
      KAMINO_KVAULT_PROGRAM_IDS["mainnet-beta"]
    );
  });

  it("keeps the two kvault programs distinct — the whole premise of the table", () => {
    expect(String(kaminoClusterConfig("devnet").kvaultProgramId)).not.toBe(
      String(kaminoClusterConfig("mainnet-beta").kvaultProgramId)
    );
  });

  it("shares one klend program across clusters (verified deployed on both)", () => {
    expect(String(kaminoClusterConfig("devnet").klendProgramId)).toBe(
      String(kaminoClusterConfig("mainnet-beta").klendProgramId)
    );
  });

  it("shares one farms program across clusters, so farms is not a second trap", () => {
    expect(String(kaminoClusterConfig("devnet").farmsProgramId)).toBe(
      String(kaminoClusterConfig("mainnet-beta").farmsProgramId)
    );
  });

  /**
   * Slot duration scales every accrual figure the SDK computes and fails
   * SILENTLY when wrong. These are measurements (2026-08-15, `getBlockTime` over
   * a 4,000-slot span), not protocol constants — this test pins that they were
   * measured per cluster rather than defaulted to one value.
   */
  it("carries a MEASURED, per-cluster slot duration that is not the SDK default", () => {
    const devnet = kaminoClusterConfig("devnet").slotDurationMs;
    const mainnet = kaminoClusterConfig("mainnet-beta").slotDurationMs;
    expect(devnet).toBe(KAMINO_SLOT_DURATION_MS.devnet);
    expect(mainnet).toBe(KAMINO_SLOT_DURATION_MS["mainnet-beta"]);
    expect(devnet).not.toBe(mainnet);
    // 400 is klend-sdk's DEFAULT_RECENT_SLOT_DURATION_MS; neither cluster is it.
    expect(devnet).not.toBe(400);
    expect(mainnet).not.toBe(400);
  });
});

describe("kaminoProgramAllowlist", () => {
  it("never contains the other cluster's kvault program", () => {
    for (const cluster of ["devnet", "mainnet-beta"] as const) {
      const allowed = kaminoProgramAllowlist(cluster);
      expect(allowed.has(foreignKvaultProgramId(cluster))).toBe(false);
      expect(allowed.has(kaminoClusterConfig(cluster).kvaultProgramId)).toBe(true);
    }
  });
});

describe("@sdp/types re-export", () => {
  it("keeps the named devnet constant identical to the table entry", () => {
    // @sdp/earn imports the named constant; @sdp/kamino reads the table. They
    // must never drift, so the constant is derived from the table — deriving
    // one from the other makes THIS test a tautology, which is why both are
    // also pinned to the on-chain address verified 2026-08-15 (see the table's
    // header in @sdp/types): a derivation re-pointed at the other cluster's
    // entry, or a table edit, fails here instead of silently filtering
    // `getProgramAccounts` against the wrong program.
    expect(KAMINO_DEVNET_KVAULT_PROGRAM_ID).toBe("devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY");
    expect(KAMINO_KVAULT_PROGRAM_IDS.devnet).toBe("devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY");
  });

  it("pins each cluster's kvault program id to its verified on-chain address", () => {
    // Every other kvault assertion here derives its expectation from
    // KAMINO_KVAULT_PROGRAM_IDS — the same table the implementation reads — so
    // they survive any edit to it, including one that re-points a cluster at a
    // wrong-but-plausible program: exactly the silent mismatch (a confident
    // empty shelf, and mainnet's id deployed on devnet besides) the table
    // exists to prevent. These literals are independent of the table: both
    // verified against Kamino's published program addresses
    // (docs.kamino.com/build/resources/program-addresses,
    // github.com/Kamino-Finance/kvault) and the vaults' `programId` on
    // Kamino's own API. A table edit re-pointing either cluster fails here.
    expect(KAMINO_KVAULT_PROGRAM_IDS["mainnet-beta"]).toBe(
      "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd"
    );
    expect(KAMINO_KVAULT_PROGRAM_IDS.devnet).toBe("devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY");
    // And the config the instruction builders actually consume reads the same
    // pinned table — a hardcoded bypass of it fails here rather than on chain.
    expect(String(kaminoClusterConfig("mainnet-beta").kvaultProgramId)).toBe(
      "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd"
    );
    expect(String(kaminoClusterConfig("devnet").kvaultProgramId)).toBe(
      "devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY"
    );
  });
});

describe("depositFloorSupported", () => {
  it("mirrors the measured per-cluster table", () => {
    expect(kaminoClusterConfig("mainnet-beta").depositFloorSupported).toBe(
      KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT["mainnet-beta"]
    );
    expect(kaminoClusterConfig("devnet").depositFloorSupported).toBe(
      KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT.devnet
    );
  });

  /**
   * Measured 2026-09-18 from the on-chain IDLs: mainnet (2.2.2) implements
   * `deposit_with_min_shares_out`, devnet (2.0.1) does not. A floored deposit
   * sent to devnet fails with Anchor 101. If Kamino upgrades devnet, flip the
   * table in @sdp/types and this test together — the assertion is the premise.
   */
  it("records that only mainnet can enforce a share floor today", () => {
    expect(kaminoClusterConfig("mainnet-beta").depositFloorSupported).toBe(true);
    expect(kaminoClusterConfig("devnet").depositFloorSupported).toBe(false);
  });
});

import {
  KAMINO_DEVNET_KVAULT_PROGRAM_ID,
  KAMINO_KVAULT_PROGRAM_IDS,
} from "@sdp/types/kamino-programs";
import { describe, expect, it } from "vitest";
import { foreignKvaultProgramId, kaminoClusterConfig, kaminoProgramAllowlist } from "./programs";

/**
 * Every figure below is pinned to the on-chain literal recorded in
 * `@sdp/types/kamino-programs`, never to the table constant the config copies:
 * a test that compares the copy to the constant it was copied from can only
 * pass with it. A wrong value in the table AND a faithful copy must fail here,
 * which is what the literals buy.
 */
describe("kaminoClusterConfig", () => {
  it("binds each cluster to its OWN kvault program", () => {
    expect(String(kaminoClusterConfig("mainnet-beta").kvaultProgramId)).toBe(
      "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd"
    );
    expect(String(kaminoClusterConfig("devnet").kvaultProgramId)).toBe(
      "devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY"
    );
  });

  it("keeps the two kvault programs distinct — the whole premise of the table", () => {
    expect(String(kaminoClusterConfig("devnet").kvaultProgramId)).not.toBe(
      String(kaminoClusterConfig("mainnet-beta").kvaultProgramId)
    );
  });

  it("shares one klend program across clusters (verified deployed on both)", () => {
    expect(String(kaminoClusterConfig("devnet").klendProgramId)).toBe(
      "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"
    );
    expect(String(kaminoClusterConfig("mainnet-beta").klendProgramId)).toBe(
      "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"
    );
  });

  it("shares one farms program across clusters, so farms is not a second trap", () => {
    expect(String(kaminoClusterConfig("devnet").farmsProgramId)).toBe(
      "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr"
    );
    expect(String(kaminoClusterConfig("mainnet-beta").farmsProgramId)).toBe(
      "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr"
    );
  });

  /**
   * Slot duration scales every accrual figure the SDK computes and fails
   * SILENTLY when wrong. These are measurements (2026-08-15, `getBlockTime` over
   * a 4,000-slot span), not protocol constants — this test pins the measured
   * values themselves rather than echoing the table they were copied into.
   */
  it("carries a MEASURED, per-cluster slot duration that is not the SDK default", () => {
    const devnet = kaminoClusterConfig("devnet").slotDurationMs;
    const mainnet = kaminoClusterConfig("mainnet-beta").slotDurationMs;
    expect(mainnet).toBe(416);
    expect(devnet).toBe(265);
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
});

describe("depositFloorSupported", () => {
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

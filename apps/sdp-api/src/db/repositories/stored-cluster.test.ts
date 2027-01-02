import { solanaClusterSchema } from "@sdp/types/solana-cluster-schema";
import { parseSolanaCluster } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { readStoredCluster, storedCluster } from "./stored-cluster";

describe("cluster ids across the mainnet rename", () => {
  it("reads the legacy mainnet-beta id as mainnet", () => {
    expect(parseSolanaCluster("mainnet-beta")).toBe("mainnet");
    expect(parseSolanaCluster("mainnet")).toBe("mainnet");
    expect(parseSolanaCluster("devnet")).toBe("devnet");
    expect(parseSolanaCluster("testnet")).toBeNull();
    expect(solanaClusterSchema.parse("mainnet-beta")).toBe("mainnet");
    expect(solanaClusterSchema.safeParse("testnet").success).toBe(false);
  });

  it("stores mainnet as mainnet-beta, which the previous revision and the CHECKs accept", () => {
    expect(storedCluster("mainnet")).toBe("mainnet-beta");
    expect(storedCluster("devnet")).toBe("devnet");
  });

  it("reads either stored id and refuses an unknown one", () => {
    expect(readStoredCluster("mainnet-beta")).toBe("mainnet");
    expect(readStoredCluster("mainnet")).toBe("mainnet");
    expect(readStoredCluster(null)).toBeNull();
    expect(() => readStoredCluster("testnet")).toThrow(/Unknown stored host_cluster/);
  });
});

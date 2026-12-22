import { readStamp, withMinimumRpcSlot, withReadFloor } from "@sdp/rpc/read-context";
import { describe, expect, it } from "vitest";
import { readPlumeVault, readPlumeVaults } from "./chain";
import {
  plumeChainFixture as fixture,
  nBnd,
  fixtureOwner as owner,
  usdc,
  nOpal as vault,
} from "./test/chain-fixture";

describe("Plume RPC budget", () => {
  it("batches five cold and three warm accounts while keeping holdings live", async () => {
    const f = await fixture();
    const initial = await readPlumeVault(f.rpc, vault, owner, usdc);
    f.setShares(5_000_000n);
    const next = await readPlumeVault(f.rpc, vault, owner, usdc);
    expect(initial.shares).toBe(10_000_000n);
    expect(next.shares).toBe(5_000_000n);
    expect(f.keyCounts).toEqual([5, 3]);
  });
  it("shares reordered duplicate requests and batches both vaults and USDC once", async () => {
    const f = await fixture([vault, nBnd]);
    f.setShares(2_000_000n, nBnd.shareMint);
    const [initial, repeated] = await Promise.all([
      readPlumeVaults(f.rpc, [vault, nBnd, nBnd], owner, usdc),
      readPlumeVaults(f.rpc, [nBnd, vault], owner, usdc),
    ]);
    expect(initial).toBe(repeated);
    expect(initial.size).toBe(2);
    expect(initial.get(vault.shareMint)).toMatchObject({
      status: "fulfilled",
      value: { shares: 10_000_000n },
    });
    expect(initial.get(nBnd.shareMint)).toMatchObject({
      status: "fulfilled",
      value: { shares: 2_000_000n },
    });
    expect(f.keyCounts).toEqual([9]);
    expect(new Set(f.batches[0]).size).toBe(9);
    expect(f.batches[0].filter((key) => key === usdc)).toHaveLength(1);

    f.setShares(3_000_000n, nBnd.shareMint);
    const next = await readPlumeVaults(f.rpc, [nBnd, vault], owner, usdc);
    expect(next.get(nBnd.shareMint)).toMatchObject({
      status: "fulfilled",
      value: { shares: 3_000_000n },
    });
    expect(f.keyCounts).toEqual([9, 6]);
    expect(f.batches[1]).not.toContain(usdc);
    expect(new Set(f.batches[1]).size).toBe(6);
  });
  it("isolates a wrong-vault holding and caches only the successful vault proof", async () => {
    const f = await fixture([vault, nBnd]);
    f.setShares(2_000_000n, nBnd.shareMint, vault.shareMint);
    const readings = await readPlumeVaults(f.rpc, [vault, nBnd], owner, usdc);
    expect(readings.get(vault.shareMint)).toMatchObject({
      status: "fulfilled",
      value: { shares: 10_000_000n },
    });
    expect(readings.get(nBnd.shareMint)).toMatchObject({
      status: "rejected",
      reason: {
        code: "VAULT_UNREADABLE",
        message: "Plume holding identity differs from the requested wallet",
      },
    });
    f.setShares(2_000_000n, nBnd.shareMint);
    const next = await readPlumeVaults(f.rpc, [vault, nBnd], owner, usdc);
    expect(next.get(nBnd.shareMint)).toMatchObject({
      status: "fulfilled",
      value: { shares: 2_000_000n },
    });
    expect(f.keyCounts).toEqual([9, 8]);
    expect(f.batches[1]).toContain(nBnd.shareMint);
    expect(f.batches[1]).not.toContain(vault.shareMint);
  });
  it("shares identical concurrent reads", async () => {
    const f = await fixture();
    await Promise.all([
      readPlumeVault(f.rpc, vault, owner, usdc),
      readPlumeVault(f.rpc, vault, owner, usdc),
    ]);
    expect(f.keyCounts).toHaveLength(1);
  });
  it("never joins a shared read under a minimum-slot scope", async () => {
    const f = await fixture();
    const live = readPlumeVault(f.rpc, vault, owner, usdc);
    const scoped = withMinimumRpcSlot(1, () => readPlumeVault(f.rpc, vault, owner, usdc));
    await Promise.all([live, scoped]);
    // The scoped read sends its own request, so the context-aware transport
    // validates its own scope; a joined response observes no RPC context.
    // Only the request count is asserted: whether the scoped request is sent
    // before or after the live reply warms the mint cache is the event loop's
    // decision, not this test's.
    expect(f.keyCounts).toHaveLength(2);
  });
  it("never joins a request sent before the caller's read floor", async () => {
    const f = await fixture();
    const live = readPlumeVault(f.rpc, vault, owner, usdc);
    const floored = withReadFloor(readStamp(), () => readPlumeVault(f.rpc, vault, owner, usdc));
    await Promise.all([live, floored]);
    // Same timing note as the scoped read above: two requests must go out;
    // their cold/warm shapes are not part of this assertion.
    expect(f.keyCounts).toHaveLength(2);
  });
  it("never caches a failed identity proof", async () => {
    const f = await fixture();
    f.failNext();
    await expect(readPlumeVault(f.rpc, vault, owner, usdc)).rejects.toThrow();
    await readPlumeVault(f.rpc, vault, owner, usdc);
    expect(f.keyCounts).toEqual([5, 5]);
  });
});

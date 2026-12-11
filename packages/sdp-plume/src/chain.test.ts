import {
  readStamp,
  withMinimumRpcSlot,
  withReadFloor,
  withRpcReadContext,
} from "@sdp/rpc/read-context";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import { PLUME_PROGRAMS, PLUME_VAULTS } from "@sdp/types/plume-programs";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import {
  address,
  createSolanaRpcFromTransport,
  getAddressEncoder,
  type RpcTransport,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readPlumeVault, readPlumeVaults } from "./chain";

const [vault, nBnd] = PLUME_VAULTS,
  usdc = wellKnownMint("USDC", "mainnet-beta");
if (!vault || !nBnd || !usdc) throw new Error("Missing pinned deployment fixture");
const owner = "11111111111111111111111111111112",
  tokenProgram = SPL_TOKEN_PROGRAMS["spl-token"];
const pubkey = (value: string) => Buffer.from(getAddressEncoder().encode(address(value)));
function token(mint: string, ownerAddress: string, balance: bigint) {
  const bytes = Buffer.alloc(165);
  pubkey(mint).copy(bytes);
  pubkey(ownerAddress).copy(bytes, 32);
  bytes.writeBigUInt64LE(balance, 64);
  bytes[108] = 1;
  return bytes;
}
function mint() {
  const bytes = Buffer.alloc(82);
  bytes[44] = 6;
  bytes[45] = 1;
  return bytes;
}
async function fixture(deployments = [vault]) {
  if (!usdc) throw new Error("Missing deposit mint fixture");
  const accounts = new Map<string, { bytes: Buffer; program: string }>();
  const shareAccounts = new Map<string, string>();
  function setShares(shares: bigint, shareMint: string = vault.shareMint, accountMint = shareMint) {
    const shareAta = shareAccounts.get(shareMint);
    if (shareAta === undefined) throw new Error(`Unknown fixture mint ${shareMint}`);
    accounts.set(shareAta, { bytes: token(accountMint, owner, shares), program: tokenProgram });
  }
  accounts.set(usdc, { bytes: mint(), program: tokenProgram });
  for (const deployment of deployments) {
    const store = Buffer.alloc(113);
    Buffer.from([195, 215, 104, 134, 185, 195, 240, 114]).copy(store);
    store.writeBigUInt64LE(1n, 9);
    pubkey(deployment.shareMint).copy(store, 17);
    pubkey(deployment.tokenEscrow).copy(store, 49);
    pubkey(PLUME_PROGRAMS.endpoint).copy(store, 81);
    accounts.set(deployment.oftStore, { bytes: store, program: PLUME_PROGRAMS.oft });
    accounts.set(deployment.tokenEscrow, {
      bytes: token(deployment.shareMint, deployment.oftStore, 100_000_000n),
      program: tokenProgram,
    });
    accounts.set(deployment.shareMint, { bytes: mint(), program: tokenProgram });
    shareAccounts.set(
      deployment.shareMint,
      await deriveAssociatedTokenAddress(owner, deployment.shareMint, tokenProgram)
    );
    setShares(10_000_000n, deployment.shareMint);
  }
  const batches: string[][] = [];
  let failNext = false;
  const transport: RpcTransport = async <T>({
    payload,
  }: Parameters<RpcTransport>[0]): Promise<T> => {
    const p = z
      .object({
        method: z.literal("getMultipleAccounts"),
        params: z.array(z.unknown()),
        id: z.union([z.string(), z.number()]),
      })
      .parse(payload);
    const keys = z.array(z.string()).parse(p.params[0]);
    batches.push(keys);
    if (failNext) {
      failNext = false;
      throw new Error("RPC unavailable");
    }
    const result = {
      context: { slot: 1n },
      value: keys.map((key) => {
        const account = accounts.get(key);
        if (account === undefined) throw new Error(`Unexpected Plume fixture account ${key}`);
        return {
          owner: account.program,
          data: [account.bytes.toString("base64"), "base64"],
          lamports: 1n,
          executable: false,
          space: BigInt(account.bytes.length),
        };
      }),
    };
    // SAFETY: this test transport supplies exactly the JSON-RPC envelope for this one Kit method.
    return { jsonrpc: "2.0", id: p.id, result } as T;
  };
  const rpc: SolanaRpc = createSolanaRpcFromTransport(withRpcReadContext(transport));
  return {
    rpc,
    batches,
    get keyCounts() {
      return batches.map((keys) => keys.length);
    },
    failNext() {
      failNext = true;
    },
    setShares,
  };
}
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

import { SdpEarnError } from "@sdp/earn/errors";
import * as plumeApi from "@sdp/earn/providers/plume/api";
import type { EarnVaultOwnerHolding, EarnVaultPositionSnapshot } from "@sdp/earn/types";
import * as rpcFactory from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { PlumeVaultDeployment } from "@sdp/types/plume-programs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlumeVaultDirectClient } from "./client";
import { fixtureOwner, nBnd, nOpal, plumeChainFixture, usdc } from "./test/chain-fixture";

const ctx = { env: {}, environment: "production" } as const;
const holderA = fixtureOwner,
  holderB = "11111111111111111111111111111113",
  emptyHolder = "11111111111111111111111111111114";
const unknownReference = usdc;
const notConfigured = { code: "DEPLOYMENT_NOT_CONFIGURED" };
const priceUnavailable = new SdpEarnError("PROVIDER_UNAVAILABLE", "Plume price unavailable");
const pricePath = (vault: PlumeVaultDeployment) => `/vaults/${vault.slug}/price`;
const sorted = (keys: readonly string[]) => [...keys].sort();
const production = <T>(operation: () => Promise<T>) =>
  runInClusterScope({ environment: "production", projectId: "test" }, operation);

async function chainWith(deployments: readonly PlumeVaultDeployment[]) {
  const f = await plumeChainFixture(deployments);
  vi.spyOn(rpcFactory, "createClusterRpc").mockReturnValue(f.rpc);
  return f;
}
function priceVaults(unavailable: readonly PlumeVaultDeployment[] = [], nBndPrice = 2) {
  return vi.spyOn(plumeApi, "plumeRequest").mockImplementation(async (path, schema) => {
    if (unavailable.some((vault) => path === pricePath(vault))) throw priceUnavailable;
    return schema.parse({ price: path === pricePath(nBnd) ? nBndPrice : 1.25 });
  });
}
const readForOwners = (holdings: readonly EarnVaultOwnerHolding[]) =>
  production(() => new PlumeVaultDirectClient().readVaultPositionsForOwners(ctx, { holdings }));
const holding = (owner: string, vault: PlumeVaultDeployment) => ({
  owner,
  providerReference: vault.shareMint,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Plume multi-owner position read", () => {
  it("reads three owners of one vault in two account requests and one price request", async () => {
    const f = await chainWith([nOpal]);
    const price = priceVaults();
    const shareAccounts = [
      await f.setHolding(holderA, nOpal.shareMint, 10_000_000n),
      await f.setHolding(holderB, nOpal.shareMint, 2_500_000n),
      await f.setHolding(emptyHolder, nOpal.shareMint, null),
    ];

    const read = await readForOwners([holderA, holderB, emptyHolder].map((o) => holding(o, nOpal)));

    expect(read.failures).toEqual([]);
    expect(read.snapshots.map(({ shares }) => shares)).toEqual(["10", "2.5", "0"]);
    expect(f.methods).toEqual(["getMultipleAccounts", "getMultipleAccounts"]);
    expect(f.batches.map(sorted)).toEqual(
      expect.arrayContaining([
        sorted([nOpal.oftStore, nOpal.tokenEscrow, nOpal.shareMint, usdc]),
        sorted(shareAccounts),
      ])
    );
    expect(price).toHaveBeenCalledTimes(1);
  });

  it("reads each vault's proof once and fetches each vault's price once", async () => {
    const f = await chainWith([nOpal, nBnd]);
    const price = priceVaults();
    const shareAccounts = await Promise.all(
      [nOpal, nBnd].flatMap((vault) =>
        [holderA, holderB].map((owner) => f.setHolding(owner, vault.shareMint, 1_000_000n))
      )
    );

    const read = await readForOwners(
      [nOpal, nBnd].flatMap((vault) => [holderA, holderB].map((owner) => holding(owner, vault)))
    );

    expect(read.snapshots).toHaveLength(4);
    expect(f.batches.map(sorted)).toEqual(
      expect.arrayContaining([
        sorted([
          ...[nOpal, nBnd].flatMap((vault) => [vault.oftStore, vault.tokenEscrow, vault.shareMint]),
          usdc,
        ]),
        sorted(shareAccounts),
      ])
    );
    expect(f.batches).toHaveLength(2);
    expect(sorted(price.mock.calls.map(([path]) => path))).toEqual(
      sorted([pricePath(nOpal), pricePath(nBnd)])
    );
  });

  it("answers each owner as the single read does, an owner without an account as zero", async () => {
    const f = await chainWith([nOpal, nBnd]);
    priceVaults();
    await f.setHolding(holderA, nOpal.shareMint, 10_000_000n);
    await f.setHolding(holderB, nBnd.shareMint, 2_500_000n);
    await f.setHolding(emptyHolder, nOpal.shareMint, null);
    const holdings = [holding(holderA, nOpal), holding(holderB, nBnd), holding(emptyHolder, nOpal)];

    const read = await readForOwners(holdings);
    const single: EarnVaultPositionSnapshot[] = [];
    for (const { owner, providerReference } of holdings)
      single.push(
        ...(await production(() =>
          new PlumeVaultDirectClient().readVaultPositions(ctx, {
            owner,
            providerReferences: [providerReference],
          })
        ))
      );

    expect(read).toEqual({ snapshots: single, failures: [] });
    expect(read.snapshots[2]).toMatchObject({
      owner: emptyHolder,
      shares: "0",
      withdrawableShares: "0",
    });
  });

  it.each(["proof", "price"] as const)(
    "rejects only the holdings of a vault whose %s cannot be read",
    async (kind) => {
      const f = await chainWith([nOpal, nBnd]);
      if (kind === "proof") f.removeAccount(nBnd.oftStore);
      priceVaults(kind === "price" ? [nBnd] : []);
      await f.setHolding(holderB, nBnd.shareMint, 1_000_000n);
      const cause = kind === "price" ? priceUnavailable : { code: "VAULT_UNREADABLE" };

      const read = await readForOwners([
        holding(holderA, nOpal),
        holding(holderA, nBnd),
        holding(holderB, nBnd),
      ]);

      expect(read).toMatchObject({
        snapshots: [{ owner: holderA, providerReference: nOpal.shareMint, shares: "10" }],
        failures: [
          { owner: holderA, providerReference: nBnd.shareMint, cause },
          { owner: holderB, providerReference: nBnd.shareMint, cause },
        ],
      });
    }
  );

  it("fails only the holdings of a vault whose price gives no computable value", async () => {
    const f = await chainWith([nOpal, nBnd]);
    priceVaults([], 1e39);
    await f.setHolding(holderB, nBnd.shareMint, 1_000_000n);
    const outOfRange = { message: "Amount is out of range" };

    const read = await readForOwners([
      holding(holderA, nBnd),
      holding(holderA, nOpal),
      holding(holderB, nBnd),
    ]);

    expect(read.snapshots).toEqual([
      {
        providerReference: nOpal.shareMint,
        owner: holderA,
        cluster: nOpal.cluster,
        shares: "10",
        withdrawableShares: "10",
        tokenMint: usdc,
        shareMint: nOpal.shareMint,
        tokenValue: "12.5",
      },
    ]);
    expect(read.failures).toMatchObject([
      { owner: holderA, providerReference: nBnd.shareMint, cause: outOfRange },
      { owner: holderB, providerReference: nBnd.shareMint, cause: outOfRange },
    ]);
  });

  it("fails only the holding whose reference is not an approved vault, without reading it", async () => {
    const f = await chainWith([nOpal]);
    const price = priceVaults();
    const shareAccount = await f.setHolding(holderA, nOpal.shareMint, 10_000_000n);

    const read = await readForOwners([
      holding(holderA, nOpal),
      { owner: holderB, providerReference: unknownReference },
    ]);

    expect(read).toMatchObject({
      snapshots: [{ owner: holderA, providerReference: nOpal.shareMint, shares: "10" }],
      failures: [{ owner: holderB, providerReference: unknownReference, cause: notConfigured }],
    });
    expect(f.batches.map(sorted)).toEqual(
      expect.arrayContaining([
        sorted([nOpal.oftStore, nOpal.tokenEscrow, nOpal.shareMint, usdc]),
        [shareAccount],
      ])
    );
    expect(f.batches).toHaveLength(2);
    expect(price.mock.calls.map(([path]) => path)).toEqual([pricePath(nOpal)]);
  });

  it("throws VAULT_UNREADABLE when no holding can be read", async () => {
    const f = await chainWith([nOpal]);
    priceVaults([nOpal]);
    await f.setHolding(holderB, nOpal.shareMint, 1_000_000n);

    await expect(
      readForOwners([holding(holderA, nOpal), holding(holderB, nOpal)])
    ).rejects.toMatchObject({
      name: "SdpPlumeError",
      code: "VAULT_UNREADABLE",
      message: "Plume could not read any of 2 requested vault positions",
      cause: priceUnavailable,
    });
  });

  it("throws VAULT_UNREADABLE without any request when no reference is an approved vault", async () => {
    const f = await chainWith([nOpal]);
    const price = priceVaults();

    await expect(
      readForOwners(
        [holderA, holderB].map((owner) => ({ owner, providerReference: unknownReference }))
      )
    ).rejects.toMatchObject({
      name: "SdpPlumeError",
      code: "VAULT_UNREADABLE",
      cause: notConfigured,
    });
    expect(f.methods).toEqual([]);
    expect(price).not.toHaveBeenCalled();
  });
});

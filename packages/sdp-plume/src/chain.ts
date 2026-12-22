import { readOwnerHoldings } from "@sdp/earn/owner-batch-read";
import { currentMinimumRpcSlot, readFloor, readStamp } from "@sdp/rpc/read-context";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import { PLUME_PROGRAMS, type PlumeVaultDeployment } from "@sdp/types/plume-programs";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import {
  type AccountInfoBase,
  type AccountInfoWithBase64EncodedData,
  address,
  bytesEqual,
  getAddressEncoder,
} from "@solana/kit";
import { getMintDecoder, getTokenDecoder } from "@solana-program/token";
import { oftStoreDecoder } from "./abi";
import { SdpPlumeError } from "./errors";
import { assertPlumeOperationActive } from "./operation";

const TOKEN = SPL_TOKEN_PROGRAMS["spl-token"];
const verifiedMints = new WeakMap<SolanaRpc, Map<string, number>>();

type PlumeAccount = AccountInfoBase & AccountInfoWithBase64EncodedData;

interface VaultReadPlan {
  vault: PlumeVaultDeployment;
  shareAta: string;
  needsMints: boolean;
}

interface PlumeVaultRead {
  shareAta: string;
  shares: bigint;
  shareAccountExists: boolean;
}

function verifiedMintsFor(rpc: SolanaRpc): Map<string, number> {
  let cached = verifiedMints.get(rpc);
  if (!cached) {
    cached = new Map();
    verifiedMints.set(rpc, cached);
  }
  return cached;
}

function vaultProofKeys(vault: PlumeVaultDeployment, needsMints: boolean, usdc: string): string[] {
  return needsMints
    ? [vault.oftStore, vault.tokenEscrow, vault.shareMint, usdc]
    : [vault.oftStore, vault.tokenEscrow];
}

async function readPlumeAccounts(
  rpc: SolanaRpc,
  addresses: readonly string[]
): Promise<ReadonlyMap<string, PlumeAccount | null>> {
  assertPlumeOperationActive();
  const result = await rpc
    .getMultipleAccounts(addresses.map(address), { encoding: "base64", commitment: "confirmed" })
    .send();
  return new Map(addresses.map((key, index) => [key, result.value[index]]));
}

async function readPlumeVaultsOnce(
  rpc: SolanaRpc,
  vaults: readonly PlumeVaultDeployment[],
  owner: string,
  usdc: string
): Promise<ReadonlyMap<string, PromiseSettledResult<PlumeVaultRead>>> {
  const mintCache = verifiedMintsFor(rpc);
  const plans = await Promise.all(
    vaults.map(async (vault): Promise<VaultReadPlan> => {
      const shareAta = await deriveAssociatedTokenAddress(owner, vault.shareMint, TOKEN);
      return { vault, shareAta, needsMints: (mintCache.get(vault.shareMint) ?? 0) <= Date.now() };
    })
  );
  const keys = new Set<string>();
  for (const { vault, shareAta, needsMints } of plans) {
    keys.add(vault.oftStore).add(vault.tokenEscrow).add(shareAta);
    if (needsMints) keys.add(vault.shareMint).add(usdc);
  }
  const accounts = await readPlumeAccounts(rpc, [...keys]);
  const readings = new Map<string, PromiseSettledResult<PlumeVaultRead>>();
  const expiresAtMs = Date.now() + 300_000;
  for (const plan of plans) {
    const { vault, needsMints } = plan;
    try {
      const value = decodeVaultRead(accounts, plan, owner, usdc);
      readings.set(vault.shareMint, { status: "fulfilled", value });
      if (needsMints) mintCache.set(vault.shareMint, expiresAtMs);
    } catch (reason) {
      readings.set(vault.shareMint, { status: "rejected", reason });
    }
  }
  return readings;
}

function decodeVaultRead(
  accounts: ReadonlyMap<string, PlumeAccount | null>,
  { vault, shareAta, needsMints }: VaultReadPlan,
  owner: string,
  usdc: string
): PlumeVaultRead {
  verifyVaultAccounts(accounts, vault, needsMints, usdc);
  return decodeShareHolding(accounts.get(shareAta), vault, owner, shareAta);
}

function verifyVaultAccounts(
  accounts: ReadonlyMap<string, PlumeAccount | null>,
  vault: PlumeVaultDeployment,
  needsMints: boolean,
  usdc: string
): void {
  const store = accounts.get(vault.oftStore);
  const escrow = accounts.get(vault.tokenEscrow);
  if (!store || !escrow || store.owner !== PLUME_PROGRAMS.oft || escrow.owner !== TOKEN)
    throw new SdpPlumeError(
      "VAULT_UNREADABLE",
      "Plume vault accounts are missing or have unexpected owners"
    );
  const decoded = oftStoreDecoder.decode(Buffer.from(store.data[0], "base64"));
  const bytes = (v: string) => getAddressEncoder().encode(address(v));
  if (
    !bytesEqual(decoded.discriminator, Uint8Array.of(195, 215, 104, 134, 185, 195, 240, 114)) ||
    !bytesEqual(decoded.mint, bytes(vault.shareMint)) ||
    !bytesEqual(decoded.escrow, bytes(vault.tokenEscrow)) ||
    !bytesEqual(decoded.endpoint, bytes(PLUME_PROGRAMS.endpoint)) ||
    decoded.rate !== 10n ** BigInt(Math.max(0, vault.shareDecimals - vault.plumeShareDecimals))
  )
    throw new SdpPlumeError(
      "VAULT_UNREADABLE",
      "Plume OFT store differs from its approved deployment"
    );
  const escrowToken = getTokenDecoder().decode(Buffer.from(escrow.data[0], "base64"));
  if (escrowToken.mint !== vault.shareMint || escrowToken.owner !== vault.oftStore)
    throw new SdpPlumeError(
      "VAULT_UNREADABLE",
      "Plume escrow identity differs from its approved deployment"
    );
  if (needsMints) {
    const shareMint = accounts.get(vault.shareMint);
    const depositMint = accounts.get(usdc);
    if (!shareMint || !depositMint || shareMint.owner !== TOKEN || depositMint.owner !== TOKEN)
      throw new SdpPlumeError("VAULT_UNREADABLE", "Plume mint identity is unavailable");
    const shares = getMintDecoder().decode(Buffer.from(shareMint.data[0], "base64"));
    const deposit = getMintDecoder().decode(Buffer.from(depositMint.data[0], "base64"));
    if (
      !shares.isInitialized ||
      shares.decimals !== vault.shareDecimals ||
      !deposit.isInitialized ||
      deposit.decimals !== 6
    )
      throw new SdpPlumeError(
        "VAULT_UNREADABLE",
        "Plume mint decimals differ from the approved deployment"
      );
  }
}

function decodeShareHolding(
  holding: PlumeAccount | null | undefined,
  vault: PlumeVaultDeployment,
  owner: string,
  shareAta: string
): PlumeVaultRead {
  if (holding === null) return { shareAta, shares: 0n, shareAccountExists: false };
  if (holding === undefined || holding.owner !== TOKEN)
    throw new SdpPlumeError("VAULT_UNREADABLE", "Plume holding has an unexpected owner");
  const token = getTokenDecoder().decode(Buffer.from(holding.data[0], "base64"));
  if (token.mint !== vault.shareMint || token.owner !== owner)
    throw new SdpPlumeError(
      "VAULT_UNREADABLE",
      "Plume holding identity differs from the requested wallet"
    );
  return { shareAta, shares: token.amount, shareAccountExists: true };
}

const inFlightReads = new WeakMap<SolanaRpc, Map<string, SharedPlumeRead>>();

interface SharedPlumeRead {
  /** `readStamp()` taken before the request was sent. */
  stamp: number;
  /** The sender's minimum-slot scope, if any: a scoped read never shares. */
  minimumSlot?: number;
  response: ReturnType<typeof readPlumeVaultsOnce>;
}

/**
 * Whether the current caller may join an in-flight shared read. A caller with
 * a minimum-slot scope always sends its own request, so the context-aware
 * transport validates its own scope, and no caller joins one sent before its
 * read floor. Only unscoped live reads share.
 */
function canJoinPlumeRead(entry: SharedPlumeRead): boolean {
  if (currentMinimumRpcSlot() !== undefined || entry.minimumSlot !== undefined) return false;
  const floor = readFloor();
  return floor === undefined || entry.stamp > floor;
}

/** Batch unique vault and wallet accounts, sharing only unscoped identical in-flight reads. */
export function readPlumeVaults(
  rpc: SolanaRpc,
  vaults: readonly PlumeVaultDeployment[],
  owner: string,
  usdc: string
): ReturnType<typeof readPlumeVaultsOnce> {
  if (vaults.length === 0) return Promise.resolve(new Map());
  const byMint = new Map(vaults.map((vault) => [vault.shareMint, vault]));
  let reads = inFlightReads.get(rpc);
  if (!reads) {
    reads = new Map();
    inFlightReads.set(rpc, reads);
  }
  const key = `${[...byMint.keys()].sort().join(",")}:${owner}:${usdc}`;
  const existing = reads.get(key);
  if (existing && canJoinPlumeRead(existing)) return existing.response;
  const entry: SharedPlumeRead = {
    stamp: readStamp(),
    minimumSlot: currentMinimumRpcSlot(),
    response: readPlumeVaultsOnce(rpc, [...byMint.values()], owner, usdc).finally(() => {
      if (reads.get(key) === entry) reads.delete(key);
    }),
  };
  reads.set(key, entry);
  return entry.response;
}

/** Read the one vault a transaction builds against using the same account proof. */
export async function readPlumeVault(
  rpc: SolanaRpc,
  vault: PlumeVaultDeployment,
  owner: string,
  usdc: string
): Promise<PlumeVaultRead> {
  const readings = await readPlumeVaults(rpc, [vault], owner, usdc);
  const reading = readings.get(vault.shareMint);
  if (reading === undefined)
    throw new SdpPlumeError("VAULT_UNREADABLE", "Missing Plume vault read");
  if (reading.status === "rejected") throw reading.reason;
  return reading.value;
}

export interface PlumeOwnerHolding {
  owner: string;
  vault: PlumeVaultDeployment;
}

async function readPlumeVaultProofs(
  rpc: SolanaRpc,
  vaults: readonly PlumeVaultDeployment[],
  usdc: string
): Promise<ReadonlyMap<string, PromiseSettledResult<PlumeVaultDeployment>>> {
  const mintCache = verifiedMintsFor(rpc);
  const plans = vaults.map((vault) => ({
    vault,
    needsMints: (mintCache.get(vault.shareMint) ?? 0) <= Date.now(),
  }));
  const keys = new Set(
    plans.flatMap(({ vault, needsMints }) => vaultProofKeys(vault, needsMints, usdc))
  );
  let accounts: ReadonlyMap<string, PlumeAccount | null>;
  try {
    accounts = await readPlumeAccounts(rpc, [...keys]);
  } catch (reason) {
    return new Map(
      vaults.map((vault): [string, PromiseSettledResult<PlumeVaultDeployment>] => [
        vault.shareMint,
        { status: "rejected", reason },
      ])
    );
  }
  const expiresAtMs = Date.now() + 300_000;
  return new Map(
    plans.map(({ vault, needsMints }): [string, PromiseSettledResult<PlumeVaultDeployment>] => {
      try {
        verifyVaultAccounts(accounts, vault, needsMints, usdc);
        if (needsMints) mintCache.set(vault.shareMint, expiresAtMs);
        return [vault.shareMint, { status: "fulfilled", value: vault }];
      } catch (reason) {
        return [vault.shareMint, { status: "rejected", reason }];
      }
    })
  );
}

export async function readPlumeVaultsForOwners(
  rpc: SolanaRpc,
  holdings: readonly PlumeOwnerHolding[],
  usdc: string
): Promise<Array<PromiseSettledResult<PlumeVaultRead>>> {
  const vaults = new Map(holdings.map(({ vault }) => [vault.shareMint, vault]));
  const proofs = readPlumeVaultProofs(rpc, [...vaults.values()], usdc);
  const [results] = await Promise.all([
    readOwnerHoldings({
      holdings,
      assertActive: assertPlumeOperationActive,
      derive: async ({ owner, vault }) => {
        const shareAta = await deriveAssociatedTokenAddress(owner, vault.shareMint, TOKEN);
        return { owner, vault, shareAta, accounts: [shareAta] };
      },
      fetch: (accounts) => readPlumeAccounts(rpc, accounts),
      read: async ({ owner, vault, shareAta }, accounts) => {
        const proof = (await proofs).get(vault.shareMint);
        if (proof === undefined)
          throw new SdpPlumeError("VAULT_UNREADABLE", "Missing Plume vault read");
        if (proof.status === "rejected") throw proof.reason;
        return decodeShareHolding(accounts.get(shareAta), vault, owner, shareAta);
      },
    }),
    proofs,
  ]);
  return results;
}

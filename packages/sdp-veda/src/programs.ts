import { type VedaDeployment, vedaDeployment } from "@sdp/types/veda-programs";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { type Address, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { deploymentNotConfigured, SdpVedaError } from "./errors";

/**
 * Veda's per-cluster deployment, as `@solana/kit` addresses.
 *
 * The address TABLE lives in `@sdp/types/veda-programs` because `@sdp/earn`
 * needs it too for the catalogue read and may not depend on this package (see
 * that file's header). This module is the thin typing layer: it turns those
 * strings into branded `Address`es and refuses a deployment that cannot be used.
 */
export interface VedaClusterConfig {
  cluster: SolanaCluster;
  vaultProgramAddress: Address;
  /** Absent when this deployment has no withdrawal queue. */
  queueProgramAddress?: Address;
  hookProgramAddress: Address;
  vaultStateAddresses: readonly Address[];
}

function toAddress(field: string, value: string): Address {
  try {
    return address(value);
  } catch (cause) {
    throw new SdpVedaError(
      "INCOMPATIBLE_DEPLOYMENT",
      `Veda deployment ${field} ${JSON.stringify(value)} is not a valid Solana address`,
      { cause }
    );
  }
}

/**
 * The programs Veda runs under on one cluster.
 *
 * Takes a CLUSTER, never an `SdpEnvironment`. Callers holding an environment
 * convert with `CLUSTER_BY_SDP_ENVIRONMENT` (`@sdp/types`) at the boundary —
 * this package refuses to make that leap itself, because "environment implies
 * cluster" is the assumption migration 0057 and `host_cluster` exist to stop.
 *
 * Throws rather than returning null: every caller here is about to build or
 * read against these addresses, and there is no useful degraded behaviour.
 */
export function vedaClusterConfig(cluster: SolanaCluster): VedaClusterConfig {
  const deployment = vedaDeployment(cluster);
  if (!deployment) throw deploymentNotConfigured(cluster);
  return toClusterConfig(cluster, deployment);
}

/**
 * The same conversion against an explicitly supplied deployment.
 *
 * Exported so tests can exercise the whole builder against a deployment
 * without going through the cluster table, and so the builder stays the half
 * that must already be right for whatever the table names next.
 */
export function toClusterConfig(
  cluster: SolanaCluster,
  deployment: VedaDeployment
): VedaClusterConfig {
  const queue = deployment.queueProgramAddress;
  return {
    cluster,
    vaultProgramAddress: toAddress("vaultProgramAddress", deployment.vaultProgramAddress),
    ...(queue === undefined
      ? {}
      : { queueProgramAddress: toAddress("queueProgramAddress", queue) }),
    hookProgramAddress: toAddress("hookProgramAddress", deployment.hookProgramAddress),
    vaultStateAddresses: deployment.vaultStateAddresses.map((value) =>
      toAddress("vaultStateAddresses", value)
    ),
  };
}

export const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

/**
 * The associated-token-account program, named because `./rent.ts` has to
 * recognise its create instructions to move their rent funding to a sponsor.
 */
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS =
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

const TOKEN_2022_PROGRAM_ADDRESS =
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** A holder's Token-2022 share account for `shareMint`, derived as the SDK derives it. */
export async function vedaShareAccountAddress(
  owner: Address,
  shareMint: Address
): Promise<Address> {
  const encoder = getAddressEncoder();
  const [shareAccount] = await getProgramDerivedAddress({
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM_ADDRESS),
    seeds: [
      encoder.encode(owner),
      encoder.encode(address(TOKEN_2022_PROGRAM_ADDRESS)),
      encoder.encode(shareMint),
    ],
  });
  return shareAccount;
}

/**
 * Programs that are the same on every cluster and may appear in a plan without
 * being cluster-specific: system, both token programs, the ATA program, memo,
 * compute budget, and the Ed25519 verifier a compliance approval rides on.
 *
 * Listed explicitly rather than skipped, so the allowlist stays a CLOSED set —
 * an unexpected program is a finding, not noise.
 */
const CLUSTER_INVARIANT_PROGRAMS: readonly string[] = [
  "11111111111111111111111111111111",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
  "ComputeBudget111111111111111111111111111111",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "Ed25519SigVerify111111111111111111111111111",
];

/**
 * Every program address a plan for this cluster may legitimately name.
 *
 * An ALLOWLIST rather than a denylist, because the failure being guarded
 * against is an instruction quietly addressed to the OTHER cluster's
 * deployment, and enumerating what is permitted is the only robust way to catch
 * that. Cluster-invariant programs are added here rather than skipped by the
 * guard, so the set is complete and readable in one place.
 */
export function vedaProgramAllowlist(config: VedaClusterConfig): ReadonlySet<string> {
  const allowed = new Set<string>(CLUSTER_INVARIANT_PROGRAMS);
  allowed.add(String(config.vaultProgramAddress));
  allowed.add(String(config.hookProgramAddress));
  if (config.queueProgramAddress) allowed.add(String(config.queueProgramAddress));
  return allowed;
}

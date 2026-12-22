import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { Address, Instruction } from "@solana/kit";
import { kaminoClusterConfig, kaminoProgramAllowlist } from "./programs";
import type { KaminoInstructionPlan } from "./types";
import { KVAULT_DISCRIMINATORS } from "./vault-instruction";

/**
 * Programs that are the same on every cluster and may appear in a plan without
 * being cluster-specific: system, both token programs, the ATA program, memo and
 * compute budget. Listed explicitly rather than skipped, so the allowlist stays
 * a closed set — an unexpected program is a finding, not noise.
 */
const CLUSTER_INVARIANT_PROGRAMS: readonly string[] = [
  "11111111111111111111111111111111",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  // biome-ignore lint/security/noSecrets: a public Solana program address, not a credential
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  MEMO_PROGRAM_ADDRESS,
  "ComputeBudget111111111111111111111111111111",
];

export class KaminoProgramMismatchError extends Error {
  constructor(
    readonly cluster: SolanaCluster,
    readonly offendingProgram: Address
  ) {
    super(
      `Kamino instruction targets ${offendingProgram}, which is not a ${cluster} program. ` +
        "This is the program-id override being silently dropped — see @sdp/kamino/sdk.ts."
    );
    this.name = "KaminoProgramMismatchError";
  }
}

/**
 * Anchor instruction discriminator: the first 8 bytes of
 * `sha256("global:<snake_case_instruction_name>")`. Pinned as bytes rather than
 * hashed at runtime so this module stays free of klend-sdk AND of node builtins;
 * `guards.test.ts` recomputes it from the name so a typo cannot survive.
 */
const KVAULT_DEPOSIT_WITH_MIN_SHARES_OUT_DISCRIMINATOR =
  KVAULT_DISCRIMINATORS.deposit_with_min_shares_out;

export class KaminoUnsupportedInstructionError extends Error {
  constructor(
    readonly cluster: SolanaCluster,
    readonly instruction: string
  ) {
    super(
      `Kamino plan encodes ${instruction}, which the ${cluster} kvault program does not implement. ` +
        "The build should have refused the share floor before reaching the SDK — see " +
        "@sdp/kamino/sdk.ts and KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT in @sdp/types."
    );
    this.name = "KaminoUnsupportedInstructionError";
  }
}

function startsWithDiscriminator(data: Instruction["data"], discriminator: readonly number[]) {
  if (!data || data.length < discriminator.length) return false;
  return discriminator.every((byte, index) => data[index] === byte);
}

/**
 * Refuse a plan that asks a cluster's kvault program for an instruction that
 * program does not implement. Today that is one case: `deposit_with_min_shares_out`
 * on devnet, whose kvault build predates the floor variant (measured 2026-09-18;
 * `KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT`). On chain the answer is Anchor 101
 * `InstructionFallbackNotFound`, AFTER the caller has been shown a floor.
 *
 * `sdk.ts` refuses a floor for such a cluster before building, so this is the
 * output-side twin of that input check — the same belt-and-braces split as
 * `assertPlanTargetsCluster`: an SDK upgrade that started emitting the floor
 * variant unasked would fail here, not in simulation.
 */
export function assertPlanInstructionsSupported(
  plan: KaminoInstructionPlan
): KaminoInstructionPlan {
  const config = kaminoClusterConfig(plan.cluster);
  if (config.depositFloorSupported) return plan;
  for (const instruction of plan.instructions) {
    if (instruction.programAddress !== config.kvaultProgramId) continue;
    if (
      startsWithDiscriminator(instruction.data, KVAULT_DEPOSIT_WITH_MIN_SHARES_OUT_DISCRIMINATOR)
    ) {
      throw new KaminoUnsupportedInstructionError(plan.cluster, "deposit_with_min_shares_out");
    }
  }
  return plan;
}

/**
 * Refuse a plan whose instructions name a program that does not belong to this
 * cluster. **The single most important check in this package.**
 *
 * Why it exists: klend-sdk's `new KaminoVault(rpc, addr, state, programId)`
 * applies `programId` to account READS only and constructs its own internal
 * client WITHOUT forwarding it. The result is a vault that reads devnet state
 * and emits instructions addressed to the MAINNET kvault program — no error, no
 * warning, and a transaction that fails on-chain or, worse, succeeds against the
 * wrong deployment. Kamino's own published recipe uses that constructor, so this
 * is the default outcome for anyone following the docs.
 *
 * `./sdk.ts` binds reads and writes together so the trap cannot spring, and this
 * asserts that it worked. Belt AND braces, deliberately: the binding is a
 * convention inside one function, while this is a property of the OUTPUT, and
 * only the second one survives an SDK upgrade that reshuffles construction.
 */
export function assertPlanTargetsCluster(plan: KaminoInstructionPlan): KaminoInstructionPlan {
  const permitted = permittedPlanPrograms(plan.cluster);

  for (const instruction of plan.instructions) {
    const program = instruction.programAddress;
    if (permitted.has(program)) continue;
    throw new KaminoProgramMismatchError(plan.cluster, program);
  }
  // Right program, but does that program's BUILD implement what we ask of it?
  return assertPlanInstructionsSupported(plan);
}

/**
 * Every program a plan for `cluster` may legitimately contain: this cluster's
 * Kamino programs plus the cluster-invariant ones.
 *
 * Shared with `EarnVaultDirectProvider.sponsoredPrograms` ON PURPOSE, so the
 * set this package ENFORCES on its own output and the set it DECLARES to a
 * paymaster are the same object rather than two lists that agree today. A
 * sponsored transaction is rejected wholesale if it touches a program the
 * paymaster does not allowlist, so a declaration that under-reported by one
 * entry would fail only in production, on a real customer's first deposit.
 * Deriving both from here makes that class of drift unrepresentable.
 */
export function permittedPlanPrograms(cluster: SolanaCluster): ReadonlySet<string> {
  return new Set<string>([...kaminoProgramAllowlist(cluster), ...CLUSTER_INVARIANT_PROGRAMS]);
}

/** Count the instructions in the transaction plan. */
export function planInstructionCount(plan: KaminoInstructionPlan): number {
  return plan.instructions.length;
}

/** Every distinct program a plan touches — useful for Kora allowlist assertions. */
export function planProgramAddresses(plan: KaminoInstructionPlan): readonly Address[] {
  const seen = new Set<Address>();
  for (const instruction of plan.instructions) {
    seen.add(instruction.programAddress);
  }
  return [...seen];
}

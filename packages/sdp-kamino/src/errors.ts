import type { VaultProviderErrorCodeOf } from "@sdp/earn/types";
import { tokenAmountRefusalMessage } from "@sdp/solana/amount";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { Address } from "@solana/kit";

/**
 * Errors this package raises, mirroring `@sdp/earn/errors` in shape: a `code`
 * the API can map to a status, and a message that says what was actually wrong.
 * Deliberately NOT re-using `@sdp/earn`'s constructors: they raise the
 * catalogue taxonomy (`SdpEarnError`), and a builder failure must not look like
 * a provider outage. The codes are the shared `VaultProviderErrorCode` subset.
 */
export type SdpKaminoErrorCode = VaultProviderErrorCodeOf<
  | "INVALID_AMOUNT"
  | "VAULT_UNREADABLE"
  | "PROGRAM_MISMATCH"
  | "DEPOSIT_REFUSED"
  | "WITHDRAWAL_LIMIT_EXCEEDED"
  | "WITHDRAW_REFUSED"
>;

export class SdpKaminoError extends Error {
  constructor(
    readonly code: SdpKaminoErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SdpKaminoError";
  }
}

export function invalidAmount(field: string): SdpKaminoError {
  return new SdpKaminoError("INVALID_AMOUNT", tokenAmountRefusalMessage(field, "not_positive", 0));
}

/**
 * Preserve the underlying RPC or decoding cause. Cluster identity is proved
 * separately; an unreadable vault alone does not establish a cluster mismatch.
 */
export function vaultUnreadable(
  vault: Address,
  cluster: SolanaCluster,
  cause: unknown
): SdpKaminoError {
  return new SdpKaminoError(
    "VAULT_UNREADABLE",
    `Kamino vault ${vault} could not be read on ${cluster}. The RPC request or vault state is unavailable.`,
    { cause }
  );
}

/**
 * A share floor requested on a cluster whose kvault build cannot enforce one.
 *
 * klend-sdk turns any `minSharesOut` into `deposit_with_min_shares_out`, which
 * Kamino's devnet program does not implement (`KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT`
 * in @sdp/types): the chain would answer Anchor 101 "InstructionFallbackNotFound"
 * after the caller has already been shown a floor. Refusing here, before any
 * RPC, keeps the recorded floor and the enforced floor equal — the same rule as
 * `acceptAtMintScale`. `DEPOSIT_REFUSED` so the API returns it as the caller's 400
 * with this sentence, matching the catalogue's `depositSlippage: null` for the row.
 */
export function depositFloorUnsupported(cluster: SolanaCluster): SdpKaminoError {
  return new SdpKaminoError(
    "DEPOSIT_REFUSED",
    `Kamino's ${cluster} vault program cannot enforce a share floor: it implements only the ` +
      "legacy deposit instruction. Omit minSharesOut for this deposit; the catalogue row " +
      "publishes depositSlippage: null for the same reason."
  );
}

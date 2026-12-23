import type { EarnDepositTokenSymbol, EarnStrategySourceKind } from "./earn";
import { type SolanaCluster, type WellKnownTokenSymbol, wellKnownMint } from "./well-known-tokens";

/**
 * Veda's on-chain deployment, per cluster.
 *
 * ── Why this table lives in `@sdp/types` ────────────────────────────────────
 * Two packages need it and neither may depend on the other: `@sdp/earn` reads
 * vault state directly for the hourly catalogue (`providers/veda/vault-state.ts`)
 * while `@sdp/veda` builds deposit instructions against the same programs.
 * Putting it in `@sdp/veda` would force the catalogue cron to load a chain SDK
 * it never calls — a workspace cycle `scripts/check-module-boundaries.mjs`
 * rejects outright. Same argument as `./kamino-programs`, and the same home.
 *
 * Mainnet: Veda redeployed the SDP USDC PRIME and OUSD PRIME vaults on a new
 * program set after misconfiguring the November 2026 pair, and named the
 * replacement vaults on 2026-12-15 (PRO-1960). The November vaults are not
 * kept for exits: when they were replaced, only Veda's own wallet held their
 * shares, so no SDP position needs their programs. Devnet retains the
 * separately deployed Test Vault confirmed by Veda's integration guide and
 * SDP's on-chain audit. Never infer deployment addresses from the SDK's IDL
 * defaults or enumerate other integrators' vaults.
 */
export interface VedaDeployment {
  /**
   * `boring_vault_svm` — holds vault state, mints shares, and executes deposits
   * and instant withdrawals.
   */
  vaultProgramAddress: string;
  /**
   * `boring_onchain_queue` — the request → fulfill → cancel withdrawal queue.
   *
   * Optional because the SDK reports a deployment without a queue as a
   * supported capability state rather than an error. A cluster whose queue is
   * absent simply offers no queued withdrawal, and
   * `vault.validateCompatibility({ requireQueue: true })` is how a caller that
   * needs one says so.
   */
  queueProgramAddress?: string;
  /**
   * `hook_program` — the Token-2022 transfer hook on the share mint. Required:
   * share transfers (including the ones a deposit and a withdrawal perform)
   * route through it, so a deployment without it cannot move shares at all.
   */
  hookProgramAddress: string;
  /**
   * The vault-state accounts SDP catalogues on this cluster.
   *
   * An explicit allowlist, never a program-account census. Veda vaults are
   * deployed per customer, so the program's account set includes other
   * integrators' vaults; enumerating it would put someone else's vault on SDP's
   * shelf. It is also what makes `riskMetadata` and `sourceKind` defensible —
   * every catalogued row traces to an address Veda named, which is the same bar
   * the Kamino curator rule sets (see `packages/sdp-earn/CLAUDE.md`).
   */
  vaultStateAddresses: readonly string[];
}

/**
 * Deposit assets SDP is willing to front for Veda, as token SYMBOLS.
 *
 * Declared cluster-agnostically and bridged to mints through the well-known
 * token catalogue, matching EarnDeclaredStrategySupport. USDC and OUSD are
 * the production PRIME assets; only USDC has a confirmed devnet mint.
 *
 * This is a CEILING, not a promise. The live vault decides what it accepts; the
 * catalogue intersects the two, so widening this never admits an asset the
 * vault has disabled.
 */
export const VEDA_DEPOSIT_TOKEN_SYMBOLS = [
  "USDC",
  "OUSD",
] as const satisfies readonly EarnDepositTokenSymbol[];

/**
 * Production vault identities for SDP. Veda named the vault-state accounts
 * (2026-12-15); each vault id and share mint is read from that account on
 * chain. Names are provider-supplied; asset selection is pinned per vault so
 * adding OUSD never makes a multi-asset vault's deposit or position ambiguous.
 *
 * Veda confirmed both PRIME strategies provide managed exposure to Figure
 * PRIME. Pin the yield source per vault so future vaults declare their own.
 *
 * The asset is pinned by SYMBOL and resolved through the well-known token
 * catalogue, per the code standards: a mint address is written exactly once,
 * in `WELL_KNOWN_TOKENS`, and these pins read it from there.
 */
const VEDA_MAINNET_VAULT_IDENTITIES = [
  {
    name: "USDC PRIME",
    sourceKind: "rwa",
    assetSymbol: "USDC",
    // biome-ignore lint/security/noSecrets: public vault state account.
    vaultStateAddress: "DGeRAzJtHf3uCtTYq1juFdZA4WdmRGVaq68HYJmFVP86",
    vaultId: 0,
    // biome-ignore lint/security/noSecrets: public vault share mint.
    shareMint: "3YowyT6MJNQgpef1gozctcyx5FMYfuGquUJu84dFimm2",
  },
  {
    name: "OUSD PRIME",
    sourceKind: "rwa",
    assetSymbol: "OUSD",
    // biome-ignore lint/security/noSecrets: public vault state account.
    vaultStateAddress: "r5Np3scE8udYksx7SCJnsaBQ9nA4i82PMyFh7Y6kfqC",
    vaultId: 1,
    // biome-ignore lint/security/noSecrets: public vault share mint.
    shareMint: "MnATXFzaKrtqyELhgZtvD4ESZB7XD9tTBU3DX17YW2q",
  },
] as const satisfies readonly {
  name: string;
  sourceKind: EarnStrategySourceKind;
  assetSymbol: WellKnownTokenSymbol;
  vaultStateAddress: string;
  vaultId: number;
  shareMint: string;
}[];

/**
 * The mainnet mint the well-known catalogue carries for a pinned vault asset.
 *
 * Throws rather than returning `undefined` on purpose: a vault pin naming a
 * token the registry does not deploy on mainnet is a programmer error that
 * must fail loudly at module load, not silently widen into "accepts no mints".
 */
function mainnetVaultMint(symbol: WellKnownTokenSymbol): string {
  const mint = wellKnownMint(symbol, "mainnet-beta");
  if (mint === undefined) {
    throw new Error(`The well-known token registry carries no mainnet-beta mint for ${symbol}`);
  }
  return mint;
}

export const VEDA_MAINNET_VAULTS = VEDA_MAINNET_VAULT_IDENTITIES.map((vault) => ({
  ...vault,
  assetMint: mainnetVaultMint(vault.assetSymbol),
}));

export function vedaVaultMetadata(cluster: SolanaCluster, vault: string) {
  return cluster === "mainnet-beta"
    ? VEDA_MAINNET_VAULTS.find((entry) => entry.vaultStateAddress === vault)
    : undefined;
}

/** The vault-state account for Veda's devnet Test Vault. */
// biome-ignore lint/security/noSecrets: on-chain account address, not a secret.
export const VEDA_DEVNET_TEST_VAULT_ADDRESS = "3wbKP5UGLT7gAZBAsLjvPC1NbfnWKtT3Dq7cniMWkzfU";

/**
 * Per-cluster deployment, or `null` when SDP has no confirmed one.
 *
 * A missing deployment fails closed at the provider boundary.
 */
export const VEDA_DEPLOYMENTS: Readonly<Record<SolanaCluster, VedaDeployment | null>> = {
  // Read from chain on 2026-12-16 (Veda named only the vaults): the vault
  // program owns both vault states, the hook is both share mints'
  // transfer-hook program, and the queue requested and fulfilled a USDC PRIME
  // withdrawal on 2026-12-15.
  "mainnet-beta": {
    // biome-ignore lint/security/noSecrets: public vault program.
    vaultProgramAddress: "Hk7HuPaah67YNneQEB2g4GeGb74DGH59e8DBn4qT2Ggc",
    // biome-ignore lint/security/noSecrets: public BoringQueue program.
    queueProgramAddress: "DcUCQaCoHqdq1F2UjRry8uBKGFxG9qXScVxdydsEo4Jh",
    // biome-ignore lint/security/noSecrets: public transfer-hook program.
    hookProgramAddress: "AFCk34JNqkGFXeH2ZfrGuTp4E7SbLrt7Jsqd4Htk8dnK",
    vaultStateAddresses: VEDA_MAINNET_VAULTS.map((vault) => vault.vaultStateAddress),
  },
  // Veda's devnet Test Vault deployment, from their integration docs and
  // measured on chain. Production uses its own programs and vaults.
  devnet: {
    // biome-ignore lint/security/noSecrets: on-chain program address, not a secret.
    vaultProgramAddress: "ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J",
    // biome-ignore lint/security/noSecrets: on-chain program address, not a secret.
    queueProgramAddress: "fh8uapqMe4GWhep9rt9qZ56Pxi9SYszkuDKXckYMQTT",
    // biome-ignore lint/security/noSecrets: on-chain program address, not a secret.
    hookProgramAddress: "BmTjMtZGcvx5XB7LwRaGq3x9hdHG1SziYikjP9BAgoE2",
    vaultStateAddresses: [VEDA_DEVNET_TEST_VAULT_ADDRESS],
  },
};

/**
 * The deployment for one cluster, or `null`.
 *
 * Takes a CLUSTER, never an `SdpEnvironment`. Callers holding an environment
 * convert with `CLUSTER_BY_SDP_ENVIRONMENT` at the boundary — "environment
 * implies cluster" is the assumption migration 0057 and `host_cluster` exist to
 * stop, and a provider whose devnet and mainnet deployments may share addresses
 * is exactly where that assumption would go unnoticed.
 */
export function vedaDeployment(cluster: SolanaCluster): VedaDeployment | null {
  return VEDA_DEPLOYMENTS[cluster] ?? null;
}

/** True when SDP has a confirmed Veda deployment for this cluster. */
export function isVedaDeployed(cluster: SolanaCluster): boolean {
  return vedaDeployment(cluster) !== null;
}

/**
 * The mints SDP will front for Veda on one cluster, resolved from the symbols
 * above through the well-known token catalogue.
 *
 * Fails closed by omission: a symbol with no mint on this cluster (USDT has no
 * devnet mint, for instance) simply contributes nothing, rather than producing
 * a mint address that does not exist there.
 */
export function vedaDepositMints(cluster: SolanaCluster): readonly string[] {
  return VEDA_DEPOSIT_TOKEN_SYMBOLS.map((symbol) => wellKnownMint(symbol, cluster)).filter(
    (mint): mint is string => mint !== undefined
  );
}

/**
 * Whether SDP fronts this mint for Veda ON THIS CLUSTER — the admission rule,
 * in ONE place.
 *
 * Two very different code paths ask it and they must never disagree: the
 * catalogue read in `@sdp/earn` decides which of a vault's enabled assets
 * become a row's `depositMints`, and the builder in `@sdp/veda` decides which
 * asset a deposit instruction spends. A row admitted under one rule and spent
 * under another is how a deposit ends up moving a token the ledger did not
 * record, which is exactly what `EarnVaultAssetIdentity` exists to catch — and
 * a check that fires is still a customer-visible failure, so the two sides
 * share this predicate rather than each restating it.
 *
 * CLUSTER-AWARE by exact mint membership, never a symbol comparison. Mainnet
 * USDC and devnet USDC share a symbol but are different mints, so a
 * symbol-level check would admit the OTHER cluster's mint — a devnet vault
 * whose asset config named mainnet USDC would catalogue (and try to spend) a
 * mint that does not exist on devnet, failing only downstream as "account not
 * found".
 *
 * Fails closed on an unknown mint: a mint the well-known catalogue does not
 * carry is not something SDP fronts anywhere.
 */
export function isVedaDepositMint(mint: string, cluster: SolanaCluster, vault: string): boolean {
  const configured = vedaVaultMetadata(cluster, vault);
  if (configured) return mint === configured.assetMint;
  return vedaDepositMints(cluster).includes(mint);
}

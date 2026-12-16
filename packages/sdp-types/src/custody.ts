import type { SdpEnvironment } from "./api-keys";

export const PROVIDER_POLICY_STATUSES = ["present", "missing", "unknown"] as const;
export const PROVIDER_POLICY_REASONS = [
  "policy_detected",
  "no_policy",
  "access_denied",
  "provider_unavailable",
  "unsupported_response",
  "not_checked",
  "stale",
  "credential_changed",
] as const;
/** Advisory presence check, never a verdict about policy strength or permission to sign. */
export interface ProviderPolicyCheck {
  status: (typeof PROVIDER_POLICY_STATUSES)[number];
  reason: (typeof PROVIDER_POLICY_REASONS)[number];
  checkedAt: string | null;
}

export const CUSTODY_PROVIDERS = [
  "local",
  "fireblocks",
  "privy",
  "coinbase_cdp",
  "para",
  "turnkey",
  "dfns",
  "ibm_haven",
  "utila",
] as const;

export type CustodyProvider = (typeof CUSTODY_PROVIDERS)[number];
export type ManagedCustodyProvider = Exclude<CustodyProvider, "local">;

export function isCustodyProvider(value: string): value is CustodyProvider {
  return CUSTODY_PROVIDERS.some((provider) => provider === value);
}

/** Whose provider account an integration runs under: the deployment's own (`managed`) or one the project supplied (`byok`). */
export const PROVIDER_MODES = ["managed", "byok"] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

/**
 * Where a wallet's provider account comes from, fixed per wallet by its owner
 * row: a custody config is `managed` (the deployment's own provider account),
 * a custody connection is `byok` (a provider account the project supplied).
 */
export const CUSTODY_MODES = PROVIDER_MODES;
export type CustodyMode = ProviderMode;

/** Providers with a BYOK runtime: the only ones a custody connection can name. */
export const BYOK_CUSTODY_PROVIDERS = [
  "privy",
  "fireblocks",
] as const satisfies readonly CustodyProvider[];
export type ByokCustodyProvider = (typeof BYOK_CUSTODY_PROVIDERS)[number];

/**
 * Whether `provider` has a BYOK runtime.
 *
 * @param provider - The custody provider to classify.
 * @returns True when a custody connection may name `provider`.
 */
export function isByokCustodyProvider(provider: string): provider is ByokCustodyProvider {
  return BYOK_CUSTODY_PROVIDERS.some((byokProvider) => byokProvider === provider);
}

/**
 * How long a wallet create keeps returning the same wallet for the same request
 * id: `permanent` when the provider also keeps a lasting id (Privy's
 * `external_id`, Coinbase CDP's account name), `24h` when only its idempotency
 * window does (Fireblocks). A provider missing from its mode makes a new
 * wallet on every call.
 */
export type WalletCreateDedupe = "permanent" | "24h";

/**
 * The custody providers whose wallet create dedupes on SDP's request id, by
 * custody mode. A keyed create on one of them releases its key after a 5xx,
 * so the same-key retry gets back the wallet the first attempt made (HOO-2565).
 */
export const WALLET_CREATE_DEDUPE = {
  managed: { privy: "permanent", coinbase_cdp: "permanent" },
  byok: { privy: "permanent", fireblocks: "24h" },
} as const satisfies {
  managed: Partial<Record<CustodyProvider, WalletCreateDedupe>>;
  byok: Partial<Record<ByokCustodyProvider, WalletCreateDedupe>>;
};

/**
 * Whether, and for how long, a wallet create on `provider` in `mode` returns
 * the same wallet for the same request id.
 *
 * @param provider - The custody provider the create runs on.
 * @param mode - `managed` for a custody config, `byok` for a custody connection.
 * @returns The dedupe window, or null when every call makes a new wallet.
 */
export function walletCreateDedupe(
  provider: CustodyProvider,
  mode: CustodyMode
): WalletCreateDedupe | null {
  const table: Partial<Record<CustodyProvider, WalletCreateDedupe>> = WALLET_CREATE_DEDUPE[mode];
  return table[provider] ?? null;
}

/**
 * Which custody modes a project may set up, by its environment. Production
 * projects hold mainnet funds, so SDP's hosted deployment never holds their
 * keys under its own provider accounts (ADR 0006).
 */
export const CUSTODY_MODES_BY_ENVIRONMENT = {
  sandbox: ["managed", "byok"],
  production: ["byok"],
} as const satisfies Record<SdpEnvironment, readonly CustodyMode[]>;

/**
 * Whether a project in `environment` may set up `mode` custody.
 *
 * @param environment - The project's environment.
 * @param mode - The custody mode being set up.
 * @returns True when `CUSTODY_MODES_BY_ENVIRONMENT` lists `mode` for `environment`.
 */
export function isCustodyModeAllowedInEnvironment(
  environment: SdpEnvironment,
  mode: CustodyMode
): boolean {
  const allowedModes: readonly CustodyMode[] = CUSTODY_MODES_BY_ENVIRONMENT[environment];
  return allowedModes.includes(mode);
}

/**
 * Why the custody setup rule refused a (provider, mode) pair for a project,
 * carried as `details.reason` on its 403.
 */
export const CUSTODY_SETUP_REFUSAL_REASONS = [
  "custody_provider_not_in_release_channel",
  "custody_mode_not_allowed",
  "provider_not_entitled",
] as const;
export type CustodySetupRefusalReason = (typeof CUSTODY_SETUP_REFUSAL_REASONS)[number];

/**
 * Why the staged-provider rule refused a ramps or Earn provider
 * for a project, carried as `details.reason` on its 403: a policy outcome, not
 * a fault.
 */
export const STAGED_PROVIDER_REFUSAL_REASONS = [
  "provider_not_in_release_channel",
  "provider_not_offered",
  "provider_not_entitled",
] as const;
export type StagedProviderRefusalReason = (typeof STAGED_PROVIDER_REFUSAL_REASONS)[number];

/**
 * Whether `reason` is one of the staged-provider rule's refusal reasons.
 *
 * @param reason - A project provider refusal reason.
 * @returns True for a `STAGED_PROVIDER_REFUSAL_REASONS` member.
 */
export function isStagedProviderRefusalReason(
  reason: string
): reason is StagedProviderRefusalReason {
  return STAGED_PROVIDER_REFUSAL_REASONS.some((stagedReason) => stagedReason === reason);
}

export interface CustodyProviderCapabilities {
  supportsSigning: boolean;
  /** Whether SDP may obtain a signature and submit the transaction itself. */
  supportsSynchronousSigning: boolean;
  supportsAsyncTransactions: boolean;
  supportsAdditionalWalletCreation: boolean;
}

export const CUSTODY_PROVIDER_CAPABILITIES: Record<CustodyProvider, CustodyProviderCapabilities> = {
  local: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: false,
  },
  fireblocks: {
    supportsSigning: true,
    supportsSynchronousSigning: false,
    supportsAsyncTransactions: true,
    supportsAdditionalWalletCreation: true,
  },
  privy: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: true,
    supportsAdditionalWalletCreation: true,
  },
  coinbase_cdp: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
  para: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
  turnkey: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
  dfns: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
  ibm_haven: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
  utila: {
    supportsSigning: true,
    supportsSynchronousSigning: true,
    supportsAsyncTransactions: false,
    supportsAdditionalWalletCreation: true,
  },
};

export const CUSTODY_PROVIDER_USE_CASES = ["issuance", "transfers", "compliance"] as const;
export type CustodyProviderUseCase = (typeof CUSTODY_PROVIDER_USE_CASES)[number];

export const CUSTODY_PROVIDER_USE_CASE_LABEL_KEYS = {
  issuance: "DashboardCustody.issuance",
  transfers: "DashboardCustody.transfers",
  compliance: "DashboardCustody.compliance",
} as const satisfies Record<CustodyProviderUseCase, string>;

export const CUSTODY_PROVIDER_CATEGORIES = ["server", "institutional"] as const;
export type CustodyProviderCategory = (typeof CUSTODY_PROVIDER_CATEGORIES)[number];

export const CUSTODY_PROVIDER_CATEGORY_DETAILS = {
  server: {
    labelKey: "DashboardCustody.providerCategoryApi",
    descriptionKey: "DashboardCustody.providerCategoryApiDescription",
  },
  institutional: {
    labelKey: "DashboardCustody.providerCategoryInstitutional",
    descriptionKey: "DashboardCustody.providerCategoryInstitutionalDescription",
  },
} as const satisfies Record<CustodyProviderCategory, { labelKey: string; descriptionKey: string }>;

export interface CustodyProviderSetupFieldOption {
  value: string;
  labelKey: string;
}

interface CustodyProviderSetupFieldBase {
  key: string;
  labelKey: string;
  required: boolean;
}

type CustodyProviderSetupFieldInput =
  | { kind: "text"; defaultValue?: string }
  | { kind: "password" }
  | {
      kind: "select";
      defaultValue: string;
      options: readonly CustodyProviderSetupFieldOption[];
    };

type CustodyProviderSetupFieldValueHandling =
  | { valueHandling: "plain" }
  | { valueHandling: "redacted_metadata"; redactionKind: "suffix" }
  | { valueHandling: "secret" };

export type CustodyProviderSetupField = CustodyProviderSetupFieldBase &
  CustodyProviderSetupFieldInput &
  CustodyProviderSetupFieldValueHandling;

/**
 * How this provider's credentials come to exist: a self-service form, or
 * none — the deployment supplies them via env.
 */
export type CustodyProviderStoredCredentialSetup =
  | { mode: "self_service"; fields: readonly CustodyProviderSetupField[] }
  | { mode: "none" };

interface CustodyProviderCatalogEntryShape {
  id: CustodyProvider;
  label: string;
  descriptionKey: string;
  category: CustodyProviderCategory;
  visible: boolean;
  technicalCapabilities: CustodyProviderCapabilities;
  useCases: readonly CustodyProviderUseCase[];
  storedCredentialSetup: CustodyProviderStoredCredentialSetup;
}

/**
 * A BYOK custody provider takes self-service credentials by type, so the custody
 * setup gate's release-channel check (which admits `byok` only for
 * `BYOK_CUSTODY_PROVIDERS`) already implies self-service setup. It also names the
 * provider's own console, where the tenant manages the credentials they bring.
 */
type CustodyProviderCatalogByIdShape = {
  [Provider in CustodyProvider]: CustodyProviderCatalogEntryShape & {
    id: Provider;
  } & (Provider extends ByokCustodyProvider
      ? {
          storedCredentialSetup: Extract<
            CustodyProviderStoredCredentialSetup,
            { mode: "self_service" }
          >;
          consoleUrl: string;
        }
      : unknown);
};

const DEFAULT_CUSTODY_PROVIDER_USE_CASES = CUSTODY_PROVIDER_USE_CASES;

export const CUSTODY_PROVIDER_CATALOG_BY_ID = {
  local: {
    id: "local",
    label: "Local Signer",
    descriptionKey: "DashboardCustody.providerLocalDescription",
    category: "server",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.local,
    useCases: ["issuance", "transfers"],
    storedCredentialSetup: { mode: "none" },
  },
  privy: {
    id: "privy",
    label: "Privy",
    consoleUrl: "https://dashboard.privy.io",
    descriptionKey: "DashboardCustody.providerPrivyDescription",
    category: "server",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.privy,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: {
      mode: "self_service",
      fields: [
        {
          key: "credentialLabel",
          labelKey: "DashboardCustody.providerCredentialLabel",
          kind: "text",
          required: true,
          defaultValue: "Privy credential",
          valueHandling: "plain",
        },
        {
          key: "scope",
          labelKey: "DashboardCustody.providerCredentialScope",
          kind: "select",
          required: true,
          defaultValue: "organization",
          options: [
            {
              value: "organization",
              labelKey: "DashboardCustody.providerCredentialScopeOrganization",
            },
            {
              value: "project",
              labelKey: "DashboardCustody.providerCredentialScopeProject",
            },
          ],
          valueHandling: "plain",
        },
        {
          key: "appId",
          labelKey: "DashboardCustody.providerPrivyAppId",
          kind: "text",
          required: true,
          valueHandling: "redacted_metadata",
          redactionKind: "suffix",
        },
        {
          key: "appSecret",
          labelKey: "DashboardCustody.providerPrivyAppSecret",
          kind: "password",
          required: true,
          valueHandling: "secret",
        },
      ],
    },
  },
  fireblocks: {
    id: "fireblocks",
    label: "Fireblocks",
    consoleUrl: "https://console.fireblocks.io",
    descriptionKey: "DashboardCustody.providerFireblocksDescription",
    category: "institutional",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.fireblocks,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: {
      mode: "self_service",
      fields: [
        {
          key: "credentialLabel",
          labelKey: "DashboardCustody.providerCredentialLabel",
          kind: "text",
          required: true,
          defaultValue: "Fireblocks credential",
          valueHandling: "plain",
        },
        {
          key: "apiKey",
          labelKey: "DashboardCustody.providerFireblocksApiKey",
          kind: "text",
          required: true,
          valueHandling: "redacted_metadata",
          redactionKind: "suffix",
        },
        {
          key: "vaultAccountId",
          // biome-ignore lint/security/noSecrets: translation key, not a credential.
          labelKey: "DashboardCustody.providerFireblocksVaultAccountId",
          kind: "text",
          required: true,
          valueHandling: "plain",
        },
      ],
    },
  },
  coinbase_cdp: {
    id: "coinbase_cdp",
    label: "Coinbase CDP",
    descriptionKey: "DashboardCustody.providerCoinbaseCdpDescription",
    category: "server",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.coinbase_cdp,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
  para: {
    id: "para",
    label: "Para",
    descriptionKey: "DashboardCustody.providerParaDescription",
    category: "server",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.para,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
  turnkey: {
    id: "turnkey",
    label: "Turnkey",
    descriptionKey: "DashboardCustody.providerTurnkeyDescription",
    category: "server",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.turnkey,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
  dfns: {
    id: "dfns",
    label: "DFNS",
    descriptionKey: "DashboardCustody.providerDfnsDescription",
    category: "institutional",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.dfns,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
  ibm_haven: {
    id: "ibm_haven",
    label: "IBM Digital Asset Haven",
    descriptionKey: "DashboardCustody.providerIbmHavenDescription",
    category: "institutional",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.ibm_haven,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
  utila: {
    id: "utila",
    label: "Utila",
    descriptionKey: "DashboardCustody.providerUtilaDescription",
    category: "institutional",
    visible: true,
    technicalCapabilities: CUSTODY_PROVIDER_CAPABILITIES.utila,
    useCases: DEFAULT_CUSTODY_PROVIDER_USE_CASES,
    storedCredentialSetup: { mode: "none" },
  },
} as const satisfies CustodyProviderCatalogByIdShape;

export type CustodyProviderCatalogEntry = (typeof CUSTODY_PROVIDER_CATALOG_BY_ID)[CustodyProvider];

export const CUSTODY_PROVIDER_CATALOG: readonly CustodyProviderCatalogEntry[] = Object.values(
  CUSTODY_PROVIDER_CATALOG_BY_ID
);

export type CustodyWalletPurpose =
  | "root"
  | "mint_authority"
  | "freeze_authority"
  | "fee_payer"
  | "transfer"
  /**
   * Signs DvP settlement for a project.
   *
   * Its own purpose because it is not an ordinary transfer wallet: it holds the
   * only key that can settle or cancel any trade in the project, it is baked
   * into every trade's address as a PDA seed, and deactivating it makes every
   * open trade under it unsettleable by anyone. A wallet carrying that much
   * consequence should not be indistinguishable from one somebody made to move
   * tokens around.
   */
  | "dvp_settlement_authority";
export type CustodyWalletStatus = "active" | "inactive";

/**
 * The provider account a new custody wallet lives under: SDP's Managed account
 * for a provider, or a BYOK connection. Exactly one is named.
 */
export type CustodyWalletOwnerTarget =
  | { provider: CustodyProvider; connectionId?: never }
  | { connectionId: string; provider?: never };

export type CreateWalletRequest = CustodyWalletOwnerTarget & {
  projectId?: string;
  label?: string;
  purpose?: CustodyWalletPurpose;
};

export interface DeleteWalletRequest {
  projectId?: string;
  provider?: CustodyProvider;
  walletId: string;
}

export interface SignerCheckRequest {
  walletId?: string;
}

export const PRIVY_OWNER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
export const WALLET_SIGNING_MODES = ["automated", "approval_required"] as const;
export type WalletSigningMode = (typeof WALLET_SIGNING_MODES)[number];

/** Quorum approval is a wallet property. Unconfigured wallets retain their provider's default. */
export function canSignSynchronously(
  provider: CustodyProvider,
  mode: WalletSigningMode | null | undefined
): boolean {
  return (
    mode !== "approval_required" &&
    CUSTODY_PROVIDER_CAPABILITIES[provider].supportsSynchronousSigning
  );
}

export interface CustodyWalletSummary {
  /** Requested mode. Omitted on wallets created without an explicit selection. */
  signingMode?: WalletSigningMode;
  /** Present for a BYOK wallet; absent for a Managed one. */
  custodyConnectionId?: string;
  id: string;
  provider?: CustodyProvider;
  isRuntimeExecutionAllowed: boolean;
  walletId: string;
  publicKey: string;
  label: string | null;
  purpose: string | null;
  status: CustodyWalletStatus;
  createdAt: string;
  balances?: CustodyWalletTokenBalance[];
}

export interface CustodyWalletBalance {
  token: "SOL";
  mint: string;
  amount: string;
  uiAmount: string;
  decimals: 9;
  usdPrice?: number;
  usdValue?: number;
}

export interface CustodyWalletTokenBalance {
  token: string;
  mint: string;
  amount: string;
  uiAmount: string;
  decimals: number;
  usdPrice?: number;
  usdValue?: number;
}

export type CustodyWalletMetadata = CustodyWalletSummary & {
  /** Returned on wallet detail reads for supported BYOK connections only. */
  providerPolicy?: ProviderPolicyCheck;
  provider: CustodyProvider;
};

export type CustodyWalletWithBalance = CustodyWalletMetadata & {
  balance: CustodyWalletBalance;
};

export interface CustodyWalletResponse {
  wallet: CustodyWalletSummary & {
    /** Advisory on BYOK creation only. Missing or unknown does not prevent creation. */
    providerPolicy?: ProviderPolicyCheck;
  };
}

export interface CustodyWalletsResponse {
  wallets: CustodyWalletSummary[];
}

export interface CustodyWalletAggregate {
  walletCount: number;
  balances: CustodyWalletTokenBalance[];
}

export interface CustodyWalletAggregateResponse {
  aggregate: CustodyWalletAggregate;
}

export interface CustodyWalletByIdResponse {
  wallet: CustodyWalletWithBalance;
}

export interface CustodyWalletMetadataResponse {
  wallet: CustodyWalletMetadata;
}

export interface SignerCheckResponse {
  walletId: string;
  walletAddress: string;
  /** Funded fee payer address used in the simulated message; nothing is spent from it. */
  feePayer: string;
  memo: string;
  /**
   * The custody wallet's Ed25519 signature over the check message, base58.
   * Verified server-side and exercised in RPC simulation only — the check
   * never broadcasts, so this signature does not exist on chain.
   */
  signature: string;
  /** Always true: signer checks run in simulation and cannot spend sponsorship. */
  simulated: true;
  checkedAt: string;
}

/** Where a devnet faucet airdrop stood when the endpoint stopped waiting for it. */
export const WALLET_FAUCET_STATUSES = ["confirmed", "failed", "timeout"] as const;
export type WalletFaucetStatus = (typeof WALLET_FAUCET_STATUSES)[number];
/** A stablecoin drip's only status: the issuer took it and sends on its own schedule. */
export const WALLET_STABLECOIN_FAUCET_STATUSES = ["requested"] as const;
export type WalletStablecoinFaucetStatus = (typeof WALLET_STABLECOIN_FAUCET_STATUSES)[number];

/**
 * `error.details.reason` on a failed stablecoin drip. `outcomeUnknown`: SDP cannot tell whether
 * the issuer sent it (no answer, a cut connection, an issuer 5xx), so the tokens may still arrive
 * and the wallet's hour stays spent. `notSent`: the issuer refused (a 4xx) or was never called,
 * so the hour is given back.
 */
export const WALLET_FAUCET_FAILURE_REASONS = {
  outcomeUnknown: "issuer_outcome_unknown",
  notSent: "issuer_not_sent",
} as const;

/**
 * What the devnet faucet can send a sandbox wallet. SOL is the cluster's own airdrop; the
 * stablecoins come from their issuer's faucet (Circle for USDC and EURC, Paxos for PYUSD and
 * USDG), so SDP never holds or signs for them.
 */
export const WALLET_STABLECOIN_FAUCET_ASSETS = ["usdc", "eurc", "pyusd", "usdg"] as const;
export type WalletStablecoinFaucetAsset = (typeof WALLET_STABLECOIN_FAUCET_ASSETS)[number];
export const WALLET_FAUCET_ASSETS = ["sol", ...WALLET_STABLECOIN_FAUCET_ASSETS] as const;
export type WalletFaucetAsset = (typeof WALLET_FAUCET_ASSETS)[number];

/** The issuer whose faucet sends each stablecoin, and the token name that faucet takes. */
export type WalletStablecoinFaucetIssuer =
  | { name: "circle"; token: "USDC" | "EURC" }
  | { name: "paxos"; token: "PYUSD" | "USDG" };
export const WALLET_STABLECOIN_FAUCET_ISSUERS = {
  usdc: { name: "circle", token: "USDC" },
  eurc: { name: "circle", token: "EURC" },
  pyusd: { name: "paxos", token: "PYUSD" },
  usdg: { name: "paxos", token: "USDG" },
} as const satisfies Record<WalletStablecoinFaucetAsset, WalletStablecoinFaucetIssuer>;

/**
 * Each issuer's own faucet site, where a person requests by hand when SDP does not. Beside the
 * issuer map, so the dashboard links each token to the issuer the API asks.
 */
export const WALLET_STABLECOIN_FAUCET_SITES = {
  circle: "https://faucet.circle.com",
  paxos: "https://faucet.paxos.com",
} as const satisfies Record<WalletStablecoinFaucetIssuer["name"], string>;

/** A devnet SOL airdrop, waited on (bounded) so the next balance read sees it. */
export interface WalletSolFaucetResponse {
  asset: "sol";
  signature: string;
  status: WalletFaucetStatus;
  /** The airdropped amount in lamports, as a decimal string. */
  lamports: string;
}

/**
 * A stablecoin drip the issuer's faucet accepted. The issuer sends it on its own schedule and
 * names no transaction, so there is no signature to wait on.
 */
export interface WalletStablecoinFaucetResponse {
  asset: WalletStablecoinFaucetAsset;
  status: WalletStablecoinFaucetStatus;
}

export type WalletFaucetResponse = WalletSolFaucetResponse | WalletStablecoinFaucetResponse;

/**
 * The assets this deployment requests itself. The rest (Circle's, without its key) are left to
 * the token's own faucet site.
 */
export interface WalletFaucetAssetsResponse {
  requestable: WalletFaucetAsset[];
}

/**
 * Lifecycle a custody Connection can be in. Counts of these are safe to publish
 * per provider; the Connections themselves are read from their own resource.
 */
export const CUSTODY_CONNECTION_LIFECYCLES = [
  "pending",
  "checking",
  "active",
  "failed",
  "deactivated",
] as const;
export type CustodyConnectionLifecycle = (typeof CUSTODY_CONNECTION_LIFECYCLES)[number];

export type InactiveCustodyConnectionLifecycle = Exclude<CustodyConnectionLifecycle, "active">;

/** Lifecycles that leave the provider unconnected for the project. */
export const INACTIVE_CUSTODY_CONNECTION_LIFECYCLES: readonly InactiveCustodyConnectionLifecycle[] =
  CUSTODY_CONNECTION_LIFECYCLES.filter(
    (lifecycle): lifecycle is InactiveCustodyConnectionLifecycle => lifecycle !== "active"
  );

/**
 * Connection lifecycles the earn wallet-binding proof distinguishes: only an
 * `active` connection proves a wallet binding, and `pending` is the state a
 * not-yet-usable connection holds instead.
 */
export const CUSTODY_CONNECTION_BINDING_LIFECYCLES = ["active", "pending"] as const;
export type CustodyConnectionBindingLifecycle =
  (typeof CUSTODY_CONNECTION_BINDING_LIFECYCLES)[number];

/** Outcome of a single connection install check. */
export const CUSTODY_CONNECTION_CHECK_STATUSES = [
  "running",
  "success",
  "failed",
  "retry_unknown",
] as const;
export type CustodyConnectionCheckStatus = (typeof CUSTODY_CONNECTION_CHECK_STATUSES)[number];

/** Why a connection install check concluded unsuccessfully. */
export const CUSTODY_CONNECTION_FAILURE_CODES = [
  "invalid_credentials",
  "provider_response_unknown",
  "provider_account_already_connected",
  "wallet_conflict",
] as const;
export type CustodyConnectionFailureCode = (typeof CUSTODY_CONNECTION_FAILURE_CODES)[number];

/** Lifecycle of the stored provider credential backing a connection. */
export const PROVIDER_CREDENTIAL_STATUSES = [
  "creating",
  "pending",
  "active",
  "failed_validation",
  "retired",
  "deactivated",
] as const;
export type ProviderCredentialStatus = (typeof PROVIDER_CREDENTIAL_STATUSES)[number];

/**
 * Whether credential lifecycle explicitly withdrew its authority, rather than
 * awaiting validation.
 */
export function isProviderCredentialRevoked(status: ProviderCredentialStatus): boolean {
  return status === "retired" || status === "deactivated";
}

export function isProviderCredentialCreationInProgress(status: ProviderCredentialStatus): boolean {
  return status === "creating";
}

/**
 * Statuses lifecycle has not ended: the credential is neither still being
 * created nor revoked. Deleting its organization deactivates it from these.
 */
export const PROVIDER_CREDENTIAL_UNENDED_STATUSES = PROVIDER_CREDENTIAL_STATUSES.filter(
  (status) =>
    !isProviderCredentialCreationInProgress(status) && !isProviderCredentialRevoked(status)
);

export const FIREBLOCKS_CSR_STATUSES = ["generating", "active", "archived"] as const;
export type FireblocksCsrStatus = (typeof FIREBLOCKS_CSR_STATUSES)[number];

export const FIREBLOCKS_CSR_TRANSITIONS = {
  generating: [],
  active: ["generating"],
  archived: ["generating", "active"],
} as const satisfies Record<FireblocksCsrStatus, readonly FireblocksCsrStatus[]>;

export const FIREBLOCKS_CSR_OPEN_STATUSES = [
  "generating",
  "active",
] as const satisfies readonly FireblocksCsrStatus[];

/** One-time cleanup owed by a credential container. A settled container has no initial work. */
export const CREDENTIAL_SECRET_INITIAL_CLEANUPS = ["inventory", "fireblocks_key", "none"] as const;
export type CredentialSecretInitialCleanup = (typeof CREDENTIAL_SECRET_INITIAL_CLEANUPS)[number];

export const CREDENTIAL_SECRET_INITIAL_CLEANUP_TRANSITIONS = {
  inventory: [],
  fireblocks_key: [],
  none: ["inventory", "fireblocks_key"],
} as const satisfies Record<
  CredentialSecretInitialCleanup,
  readonly CredentialSecretInitialCleanup[]
>;

/** Exact-version cleanup is independent of whether retention and ownership allow it yet. */
export const CREDENTIAL_SECRET_CLEANUP_STATUSES = ["unconfirmed", "completed"] as const;
export type CredentialSecretCleanupStatus = (typeof CREDENTIAL_SECRET_CLEANUP_STATUSES)[number];

export const CREDENTIAL_SECRET_CLEANUP_TRANSITIONS = {
  unconfirmed: [],
  completed: ["unconfirmed"],
} as const satisfies Record<
  CredentialSecretCleanupStatus,
  readonly CredentialSecretCleanupStatus[]
>;

/** State of one stored version of a provider credential's secret, the same in every credential store. */
export const CREDENTIAL_SECRET_VERSION_STATES = [
  "enabled",
  "disabled",
  "destroy_scheduled",
  "destroyed",
] as const;
export type CredentialSecretVersionState = (typeof CREDENTIAL_SECRET_VERSION_STATES)[number];

/**
 * Each state names the states it may be reached from. A version is born enabled; disabling is
 * one-way (no account holds the permission to re-enable), and `destroyed` is terminal. A store that
 * delays destruction answers a destroy with `destroy_scheduled`: unreadable at once, and moved to
 * `destroyed` by the store itself when its delay ends.
 */
export const CREDENTIAL_SECRET_VERSION_TRANSITIONS = {
  enabled: [],
  disabled: ["enabled"],
  destroy_scheduled: ["enabled", "disabled"],
  destroyed: ["enabled", "disabled", "destroy_scheduled"],
} as const satisfies Record<CredentialSecretVersionState, readonly CredentialSecretVersionState[]>;

/** The states a caller may ask a store to move a version to. */
export type CredentialSecretVersionTarget = Exclude<
  CredentialSecretVersionState,
  "enabled" | "destroy_scheduled"
>;

/** Only an enabled version can be read. */
export function isCredentialSecretVersionReadable(state: CredentialSecretVersionState): boolean {
  return state === "enabled";
}

export function isCredentialSecretVersionLive(state: CredentialSecretVersionState): boolean {
  switch (state) {
    case "enabled":
    case "disabled":
      return true;
    case "destroy_scheduled":
    case "destroyed":
      return false;
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}

export type CredentialSecretVersionChange = "apply" | "unchanged" | "refused";

/**
 * What a store does when asked to move a version from `from` to `to`. Repeating a change is
 * `unchanged`, and so is destroying a version already scheduled for it.
 */
export function credentialSecretVersionChange(
  from: CredentialSecretVersionState,
  to: CredentialSecretVersionTarget
): CredentialSecretVersionChange {
  if (from === to) return "unchanged";
  if (from === "destroy_scheduled" && to === "destroyed") return "unchanged";
  const sources: readonly CredentialSecretVersionState[] =
    CREDENTIAL_SECRET_VERSION_TRANSITIONS[to];
  return sources.includes(from) ? "apply" : "refused";
}

export interface CustodyProviderSetupStatus {
  provider: CustodyProvider;
  /** SDP supplies the provider to this project as Managed custody (Integration State Provided). */
  managedProvided: boolean;
  /** Bounded per provider: counts only, never a nested Connection inventory. */
  connectionCounts: Record<CustodyConnectionLifecycle, number>;
}

export interface CustodySetupStatusResponse {
  providers: CustodyProviderSetupStatus[];
}

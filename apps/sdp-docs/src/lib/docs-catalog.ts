/**
 * Docs-owned descriptions of SDP's modules, ramp providers and the action
 * modules an API key can be granted. Pages never list these by hand: the generated blocks in
 * docs-blocks.ts render them for whatever the build's release channel publishes
 * (src/generated/public-surface.json), so a module or provider appears in an
 * overview exactly when its own pages do.
 *
 * Free of runtime workspace imports (types only), like release-channel.ts:
 * source.config.ts loads it.
 */

import type { ActionModule } from "@sdp/types/actions";
import type { CustodyProvider } from "@sdp/types/custody";
import type { RampProviderId } from "@sdp/types/provider-access";
import type { SdpModule } from "@sdp/types/release-channels";

/** One product module as the introduction and the AI guide describe it. */
export type ModuleEntry = {
  /** An SDP module, or `core` for what every channel runs. */
  module: SdpModule | "core";
  name: string;
  summary: string;
  /** The capability line the llms files and the AI guide list. */
  capability: string;
};

export const DOCS_MODULES: readonly ModuleEntry[] = [
  {
    module: "issuance",
    name: "Issuance",
    summary: "Deploy, mint, burn, freeze, pause, and seize tokens built on Token-2022",
    capability: "Token issuance and lifecycle operations",
  },
  {
    module: "custody",
    name: "Custody",
    summary: "Provision and operate Solana wallets through interchangeable custody providers",
    capability: "Wallets and custody",
  },
  {
    module: "core",
    name: "API keys and projects",
    summary: "Project-scoped API keys with explicit grants by module",
    capability: "API key management and projects",
  },
  {
    module: "payments",
    name: "Payments",
    summary: "Move funds onchain: transfers, batches, recurring payments, and payment requests",
    capability: "Payments, transfers, and recurring payments",
  },
  {
    module: "ramps",
    name: "Ramps",
    summary: "Move between fiat and onchain funds through interchangeable ramp providers",
    capability: "Fiat on-ramps and off-ramps",
  },
  {
    module: "earn",
    name: "Earn",
    summary: "Discover DeFi and RWA strategies for customer-wallet deposits and withdrawals",
    capability: "DeFi and RWA strategies, customer-signed transactions, and positions",
  },
  {
    module: "compliance",
    name: "Compliance",
    summary: "Screen wallets and transactions against your regulatory program",
    capability: "Compliance screening",
  },
  {
    module: "issuance",
    name: "Asset profiles",
    summary: "Issued-asset identity and metadata, and the public token metadata URI",
    capability: "Asset profiles and public token metadata",
  },
];

/** Tutorial links shown only when their module is available on this build. */
export const DOCS_TUTORIALS: readonly {
  title: string;
  href: string;
  description: string;
  module?: SdpModule;
}[] = [
  {
    title: "Send a payment",
    href: "/docs/tutorials/end-to-end-payment-flow",
    description: "Move from wallet setup to settlement and reconciliation.",
    module: "payments",
  },
  {
    title: "Issue a regulated stablecoin",
    href: "/docs/tutorials/issue-a-regulated-stablecoin",
    description: "Follow the token issuance workflow and its controls.",
    module: "issuance",
  },
];

/** A custody provider's description and optional customer setup guide. */
export type CustodyProviderEntry = {
  name: string;
  description: string;
  /** `byok`: the guide covers only BYOK setup, so it follows `byokCustodyProviders`. */
  guide?: { title: string; href: string; description: string; mode?: "byok" };
};

/**
 * The custody providers `<CustodyProviderTable />` lists, in display order.
 * Local signing is left out: it runs only in a self-hosted deployment, which
 * the self-hosting pages cover. Names repeat `CUSTODY_PROVIDER_CATALOG_BY_ID`
 * labels because this file stays free of runtime workspace imports.
 */
export const DOCS_CUSTODY_PROVIDERS = {
  privy: { name: "Privy", description: "Embedded wallet infrastructure platform" },
  anchorage: {
    name: "Anchorage Digital",
    description: "Institutional custody with approved withdrawals",
    guide: {
      title: "Connect Anchorage Digital",
      href: "/docs/wallet-operations/anchorage",
      description: "Import your Anchorage wallet for approved SOL and USDC withdrawals.",
      mode: "byok",
    },
  },
  fireblocks: {
    name: "Fireblocks",
    description: "Digital asset infrastructure company",
    guide: {
      title: "Connect Fireblocks",
      href: "/docs/wallet-operations/fireblocks",
      description: "Connect your own Fireblocks workspace for production custody.",
      mode: "byok",
    },
  },
  coinbase_cdp: { name: "Coinbase CDP", description: "Embedded wallets for developers" },
  para: { name: "Para", description: "Wallet and authentication suite" },
  turnkey: { name: "Turnkey", description: "Non-custodial wallet infrastructure platform" },
  dfns: { name: "DFNS", description: "Digital asset wallet infrastructure" },
  ibm_haven: {
    name: "IBM Digital Asset Haven",
    description: "Institutional custody on IBM Digital Asset Haven",
  },
  utila: { name: "Utila", description: "Vault-backed wallet signing through service accounts" },
} as const satisfies Record<Exclude<CustodyProvider, "local">, CustodyProviderEntry>;

/** One ramp provider's capabilities; its page is /docs/payments/ramps-<provider>. */
export type RampProviderEntry = {
  provider: RampProviderId;
  name: string;
  onramp: string;
  offramp: string;
  sandbox: string;
  deliveryMode: string;
  bestFor: string;
  notes: string;
};

export const DOCS_RAMP_PROVIDERS: readonly RampProviderEntry[] = [
  {
    provider: "moonpay",
    name: "MoonPay",
    onramp: "✓",
    offramp: "✓",
    sandbox: "✓",
    deliveryMode: "hosted",
    bestFor: "Fast sandbox iteration; broad payment-method coverage (corridor-dependent).",
    notes: "Separate sandbox and production credentials, chosen per request.",
  },
  {
    provider: "stripe",
    name: "Stripe",
    onramp: "✓",
    offramp: "✗",
    sandbox: "✓ (shared credentials)",
    deliveryMode: "session_widget",
    bestFor: "Widget/session-embedded onramp UI; onramp only.",
    notes: "No separate sandbox credentials: supply a Stripe test-mode secret key.",
  },
];

/**
 * A code fence tagged `rotate-providers` names this provider; the page rotates
 * it through the published providers (source.config.ts) and text outputs name
 * the first published one (docs-blocks.ts).
 */
export const ROTATE_PROVIDERS_TOKEN = '"moonpay"';

/** The ramp providers this build publishes, in catalog order. */
export function publishedRampProviderIds(published: readonly RampProviderId[]): RampProviderId[] {
  const publishedIds = new Set(published);
  return DOCS_RAMP_PROVIDERS.map((entry) => entry.provider).filter((id) => publishedIds.has(id));
}

/** What each action module covers; which verbs it has comes from the manifest. */
export const DOCS_ACTION_MODULES = {
  transfers: "Single transfers from a custody wallet",
  transfer_batches: "Batches of transfers, and their estimates",
  payment_requests: "Payment requests and their payment links",
  counterparties: "Counterparties, their accounts, and provider requirements",
  transactions: "The unified transaction list; each row also needs the read of its own module",
  recurring:
    "Recurring payments and their collection attempts; on experimental, also subscription plans and subscriptions",
  wallets: "Custody wallets and their balances",
  compliance: "Address screening",
  api_keys: "API keys",
  projects: "Projects and provider availability",
  members: "Organization and project members",
  organizations: "Organization settings and provider access",
  feedback: "Dashboard feedback to the SDP team",
  onramp: "On-ramp currencies, estimates and quotes",
  offramp: "Off-ramp currencies, estimates and quotes",
  ramp_transfers: "Ramp transfer cancellation and sandbox simulation",
  issuance: "Tokens, templates, asset profiles, and their on-chain actions",
  dvp: "Delivery-versus-payment trades",
  earn: "Earn strategies, deposits, withdrawals and programs",
  private_channels: "Private channel instances, channels and movements",
  helius_rings: "Helius Rings wallets, rings and operations",
} as const satisfies Record<ActionModule, string>;

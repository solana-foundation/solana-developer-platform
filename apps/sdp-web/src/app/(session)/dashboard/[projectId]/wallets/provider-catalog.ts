import {
  CUSTODY_PROVIDER_USE_CASE_LABEL_KEYS,
  type CustodyProvider,
  type CustodyProviderCapabilities,
  type CustodyProviderCategory,
  type CustodyProviderSetupField,
  type CustodyProviderSetupFieldOption,
  type CustodyProviderUseCase,
  CUSTODY_PROVIDER_CATALOG as SHARED_CUSTODY_PROVIDER_CATALOG,
} from "@sdp/types/custody";
import type { MessageKey } from "@/i18n/messages";

export const CUSTODY_CAPABILITY_LABEL_KEYS: Record<CustodyProviderUseCase, MessageKey> =
  CUSTODY_PROVIDER_USE_CASE_LABEL_KEYS;

type WalletProviderCategory = CustodyProviderCategory;

export type KnownCustodyProvider = CustodyProvider;

type DashboardCustodyProviderSetupField = CustodyProviderSetupField & {
  labelKey: MessageKey;
  helpTextKey: MessageKey;
  options?: readonly (CustodyProviderSetupFieldOption & { labelKey: MessageKey })[];
};

type DashboardCustodyProviderStoredCredentialSetup =
  | { mode: "self_service"; fields: readonly DashboardCustodyProviderSetupField[] }
  | { mode: "none" };

export interface CustodyProviderCatalogEntry {
  id: KnownCustodyProvider;
  label: string;
  descriptionKey: MessageKey;
  category: WalletProviderCategory;
  visible: boolean;
  technicalCapabilities: CustodyProviderCapabilities;
  useCases: readonly CustodyProviderUseCase[];
  storedCredentialSetup: DashboardCustodyProviderStoredCredentialSetup;
  supportsAdditionalWallets: boolean;
  supportsSigning: boolean;
  capabilities: readonly CustodyProviderUseCase[];
}

export const CUSTODY_PROVIDER_CATALOG: CustodyProviderCatalogEntry[] =
  SHARED_CUSTODY_PROVIDER_CATALOG.map((provider) => ({
    ...provider,
    supportsAdditionalWallets: provider.technicalCapabilities.supportsAdditionalWalletCreation,
    supportsSigning: provider.technicalCapabilities.supportsSigning,
    capabilities: provider.useCases,
  }));

const PROVIDER_LABELS = new Map(
  CUSTODY_PROVIDER_CATALOG.map((provider) => [provider.id, provider.label])
);

const PROVIDER_SET = new Set<KnownCustodyProvider>(
  CUSTODY_PROVIDER_CATALOG.map((provider) => provider.id)
);

const PROVIDER_CATALOG_BY_ID = new Map(
  CUSTODY_PROVIDER_CATALOG.map((provider) => [provider.id, provider])
);

export function isKnownCustodyProvider(value: string): value is KnownCustodyProvider {
  return PROVIDER_SET.has(value as KnownCustodyProvider);
}

export function formatCustodyProviderName(provider: string): string {
  return PROVIDER_LABELS.get(provider as KnownCustodyProvider) ?? provider;
}

export function getCustodyProviderEntry(
  provider: KnownCustodyProvider
): CustodyProviderCatalogEntry {
  const entry = PROVIDER_CATALOG_BY_ID.get(provider);
  if (!entry) {
    throw new Error(`Custody provider missing from the catalog: ${provider}`);
  }
  return entry;
}

import { canSignSynchronously, type WalletSigningMode } from "@sdp/types/custody";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import {
  formatCustodyProviderName,
  isKnownCustodyProvider,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import type {
  ApiPlaygroundEndpointConfig,
  ApiPlaygroundFieldConfig,
  ApiPlaygroundFieldOption,
} from "@/components/api-playground-shell";
import type { useTranslations } from "@/i18n/provider";
import { mergeOpenApiPlaygroundEndpoints } from "@/lib/api-playground-openapi-catalog";

export interface WalletsPlaygroundWalletView {
  walletId: string;
  signingMode?: WalletSigningMode;
  label: string | null;
  provider: string | null;
  publicKey: string;
}

interface BuildWalletsPlaygroundConfigOptions {
  /** The custody providers SDP provides to the project as Managed custody. */
  managedProviders: KnownCustodyProvider[];
  wallets: WalletsPlaygroundWalletView[];
  t: ReturnType<typeof useTranslations>;
}

function buildPurposeOptions(t: ReturnType<typeof useTranslations>): ApiPlaygroundFieldOption[] {
  return [
    { label: t("DashboardCustody.mintAuthority"), value: "mint_authority" },
    { label: t("DashboardCustody.freezeAuthority"), value: "freeze_authority" },
    { label: t("DashboardCustody.feePayer"), value: "fee_payer" },
    { label: t("DashboardCustody.transfers"), value: "transfer" },
  ];
}

function buildWalletOptions(wallets: WalletsPlaygroundWalletView[]): ApiPlaygroundFieldOption[] {
  return wallets.map((wallet) => ({
    value: wallet.walletId,
    label: wallet.label?.trim() ? `${wallet.label} (${wallet.walletId})` : wallet.walletId,
  }));
}

function buildProviderOptions(providers: KnownCustodyProvider[]): ApiPlaygroundFieldOption[] {
  return providers.map((provider) => ({
    value: provider,
    label: formatCustodyProviderName(provider),
  }));
}

function buildSelectOrTextField(
  key: string,
  label: string,
  placeholder: string,
  options: ApiPlaygroundFieldOption[],
  required = true
): ApiPlaygroundFieldConfig {
  if (options.length === 0) {
    return { key, label, placeholder, required };
  }

  return {
    key,
    label,
    placeholder,
    kind: "select",
    options,
    defaultValue: options[0]?.value ?? "",
    required,
  };
}

export function buildWalletsPlaygroundEndpointConfigs({
  managedProviders,
  wallets,
  t,
}: BuildWalletsPlaygroundConfigOptions): ApiPlaygroundEndpointConfig[] {
  const walletOptions = buildWalletOptions(wallets);
  const synchronousWalletOptions = buildWalletOptions(
    wallets.filter(
      ({ provider, signingMode }) =>
        provider !== null &&
        isKnownCustodyProvider(provider) &&
        canSignSynchronously(provider, signingMode)
    )
  );
  const providerOptions = buildProviderOptions(managedProviders);
  const firstWallet = wallets[0];
  const exampleWalletId = firstWallet?.walletId ?? "privy_wallet_123";
  const exampleWalletLabel = firstWallet?.label?.trim() || t("DashboardCustody.mainWallet");
  const examplePublicKey = firstWallet?.publicKey ?? "11111111111111111111111111111111";

  const curatedEndpoints: ApiPlaygroundEndpointConfig[] = [
    {
      id: "list-wallets",
      title: t("DashboardCustody.playgroundListWallets"),
      method: "GET",
      path: "/v1/wallets",
      pathFields: [],
      bodyFields: [],
      expectedResponse: {
        data: {
          wallets:
            wallets.length > 0
              ? wallets.map((wallet) => ({
                  walletId: wallet.walletId,
                  label: wallet.label,
                  provider: wallet.provider,
                  publicKey: wallet.publicKey,
                }))
              : [
                  {
                    walletId: exampleWalletId,
                    label: exampleWalletLabel,
                    provider: "privy",
                    publicKey: examplePublicKey,
                  },
                ],
        },
      },
    },
    {
      id: "get-wallet",
      title: t("DashboardCustody.playgroundGetWallet"),
      method: "GET",
      path: "/v1/wallets/{walletId}",
      pathFields: [
        buildSelectOrTextField(
          "walletId",
          "{walletId}",
          t("DashboardCustody.walletId"),
          walletOptions
        ),
      ],
      bodyFields: [],
      expectedResponse: {
        data: {
          wallet: {
            walletId: exampleWalletId,
            label: exampleWalletLabel,
            publicKey: examplePublicKey,
          },
        },
      },
    },
    {
      id: "aggregate-balances",
      title: t("DashboardCustody.playgroundAggregateBalances"),
      method: "GET",
      path: "/v1/wallets/balances/aggregate",
      pathFields: [],
      bodyFields: [],
      expectedResponse: {
        data: {
          aggregate: {
            walletCount: wallets.length || 1,
            balances: [
              { token: "SOL", uiAmount: "12.34" },
              { token: "USDC", uiAmount: "2500.00" },
            ],
          },
        },
      },
    },
    {
      id: "create-wallet",
      title: t("DashboardCustody.playgroundCreateWallet"),
      method: "POST",
      path: "/v1/wallets",
      pathFields: [],
      bodyFields: [
        buildSelectOrTextField(
          "provider",
          t("DashboardCustody.playgroundProviderField"),
          t("DashboardCustody.provider"),
          providerOptions,
          false
        ),
        {
          key: "connectionId",
          label: t("DashboardCustody.connectionIdLabel"),
          placeholder: "cconn_…",
          description: t("DashboardCustody.playgroundSigningHint"),
        },
        {
          key: "signingMode",
          label: t("DashboardCustody.signingMode"),
          kind: "select",
          options: [
            { value: "automated", label: t("DashboardCustody.signingAutomated") },
            { value: "approval_required", label: t("DashboardCustody.signingApproval") },
          ],
        },
        {
          key: "privyOwnerId",
          label: t("DashboardCustody.signingQuorum"),
        },
        {
          key: "label",
          label: t("DashboardCustody.playgroundLabelField"),
          placeholder: t("DashboardCustody.mainSettlementWallet"),
          defaultValue: exampleWalletLabel,
          required: true,
        },
        {
          key: "purpose",
          label: t("DashboardCustody.playgroundPurposeField"),
          placeholder: t("DashboardCustody.selectWalletPurpose"),
          kind: "select",
          options: buildPurposeOptions(t),
          defaultValue: "transfer",
        },
      ],
      expectedResponse: {
        data: {
          wallet: {
            walletId: exampleWalletId,
            label: exampleWalletLabel,
            provider: managedProviders[0] ?? "privy",
            publicKey: examplePublicKey,
          },
        },
      },
    },
    {
      id: "signer-check",
      title: t("DashboardCustody.playgroundSignerCheck"),
      method: "POST",
      path: "/v1/wallets/signer-check",
      pathFields: [],
      bodyFields: [
        buildSelectOrTextField(
          "walletId",
          "walletId",
          t("DashboardCustody.walletId"),
          synchronousWalletOptions
        ),
      ],
      expectedResponse: {
        data: {
          walletId: exampleWalletId,
          signature: "5n2ExampleSignature",
          simulated: true,
        },
      },
    },
  ];

  return mergeOpenApiPlaygroundEndpoints("wallets", curatedEndpoints);
}

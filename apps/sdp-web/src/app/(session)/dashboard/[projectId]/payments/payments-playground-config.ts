import { ONCHAIN_TRANSFER_STATUSES, PAYMENT_TRANSFER_STATUSES } from "@sdp/types/payments";
import type { RampProviderId } from "@sdp/types/provider-access";
import type {
  ApiPlaygroundEndpointConfig,
  ApiPlaygroundFieldConfig,
  ApiPlaygroundFieldOption,
} from "@/components/api-playground-shell";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { mergeOpenApiPlaygroundEndpoints } from "@/lib/api-playground-openapi-catalog";
import { getRampProviderLabel } from "@/lib/ramps";

interface PaymentsPlaygroundWalletView {
  id: string;
  label: string | null;
  publicKey: string;
  walletId: string;
}

export interface PaymentsPlaygroundTransferView {
  id: string;
  status: string;
}

interface BuildPaymentsPlaygroundConfigOptions {
  transfers: PaymentsPlaygroundTransferView[];
  wallets: PaymentsPlaygroundWalletView[];
  /** The ramp providers the dashboard offers (`getEnabledRampProviders`); the quote endpoints pick from these only. */
  rampProviders: readonly RampProviderId[];
}

const fiatCurrencyOptions: ApiPlaygroundFieldOption[] = [{ label: "USD", value: "USD" }];
const exampleWalletAddressFallback = "1".repeat(32);
const exampleMintAddress = ["USDCMint", "1".repeat(30)].join("");

function buildProviderWalletOptions(
  wallets: PaymentsPlaygroundWalletView[]
): ApiPlaygroundFieldOption[] {
  return wallets.map((wallet) => ({
    value: wallet.walletId,
    label: wallet.label?.trim() ? `${wallet.label} (${wallet.walletId})` : wallet.walletId,
  }));
}

function buildCustodyWalletOptions(
  wallets: PaymentsPlaygroundWalletView[]
): ApiPlaygroundFieldOption[] {
  return wallets.map((wallet) => ({
    value: wallet.id,
    label: wallet.label?.trim() ? `${wallet.label} (${wallet.id})` : wallet.id,
  }));
}

function buildTransferOptions(
  transfers: PaymentsPlaygroundTransferView[]
): ApiPlaygroundFieldOption[] {
  return transfers.map((transfer) => ({
    value: transfer.id,
    label: `${transfer.id} (${transfer.status})`,
  }));
}

function buildRampProviderOptions(
  rampProviders: readonly RampProviderId[]
): ApiPlaygroundFieldOption[] {
  return rampProviders.map((provider) => ({
    label: getRampProviderLabel(provider),
    value: provider,
  }));
}

function buildSelectBackedField(
  key: string,
  label: string,
  placeholder: string,
  options: ApiPlaygroundFieldOption[],
  required = true
): ApiPlaygroundFieldConfig {
  if (options.length === 0) {
    return {
      key,
      label,
      placeholder,
      required,
    };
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

export function buildPaymentsPlaygroundEndpointConfigs(
  { transfers, wallets, rampProviders }: BuildPaymentsPlaygroundConfigOptions,
  t: (key: MessageKey, values?: TranslationValues) => string
): ApiPlaygroundEndpointConfig[] {
  const rampProviderOptions = buildRampProviderOptions(rampProviders);
  const providerWalletOptions = buildProviderWalletOptions(wallets);
  const custodyWalletOptions = buildCustodyWalletOptions(wallets);
  const transferOptions = buildTransferOptions(transfers);
  const walletIdField = buildSelectBackedField(
    "walletId",
    "{walletId}",
    t("DashboardPayments.playground.walletIdPlaceholder"),
    providerWalletOptions
  );
  const transferIdField = buildSelectBackedField(
    "transferId",
    "{transferId}",
    t("DashboardPayments.playground.transferIdPlaceholder"),
    transferOptions
  );
  const sourceCustodyWalletIdField = buildSelectBackedField(
    "sourceCustodyWalletId",
    "sourceCustodyWalletId",
    t("DashboardPayments.playground.custodyWalletIdPlaceholder"),
    custodyWalletOptions
  );
  const destinationCustodyWalletIdField = buildSelectBackedField(
    "destinationCustodyWalletId",
    "destinationCustodyWalletId",
    t("DashboardPayments.playground.destinationWalletIdPlaceholder"),
    custodyWalletOptions
  );
  const firstWallet = wallets[0];
  const firstTransfer = transfers[0];
  const exampleWalletId = firstWallet?.walletId ?? "wal_ops_123";
  const exampleWalletAddress = firstWallet?.publicKey ?? exampleWalletAddressFallback;
  const exampleTransferId = firstTransfer?.id ?? "xfr_live_123";

  const curatedEndpoints: ApiPlaygroundEndpointConfig[] = [
    {
      id: "wallet-balances",
      title: t("DashboardPayments.playground.getWalletBalances"),
      method: "GET",
      path: "/v1/payments/wallets/{walletId}/balances",
      pathFields: [walletIdField],
      bodyFields: [],
      expectedResponse: {
        data: {
          walletId: exampleWalletId,
          address: exampleWalletAddress,
          balances: [
            {
              token: "USDC",
              mint: exampleMintAddress,
              amount: "100000000",
              uiAmount: "100.00",
              decimals: 6,
            },
          ],
        },
      },
    },
    {
      id: "execute-transfer",
      title: t("DashboardPayments.playground.executeTransfer"),
      method: "POST",
      path: "/v1/payments/transfers/execute",
      pathFields: [],
      bodyFields: [
        sourceCustodyWalletIdField,
        {
          key: "anchorage",
          label: "anchorage",
          valueType: "json",
          custodyProvider: "anchorage",
          placeholder: '{"purpose":"REBALANCE"}',
        },
        {
          key: "destination",
          label: "destination",
          placeholder: t("DashboardPayments.playground.solanaAddressPlaceholder"),
          required: true,
        },
        {
          key: "counterpartyAccountId",
          label: "counterpartyAccountId",
          placeholder: t("DashboardPayments.playground.optionalCounterpartyAccount"),
        },
        {
          key: "token",
          label: "token",
          placeholder: t("DashboardPayments.playground.usdc"),
          defaultValue: "USDC",
          required: true,
        },
        {
          key: "amount",
          label: "amount",
          placeholder: "100.00",
          defaultValue: "100.00",
          required: true,
        },
        {
          key: "memo",
          label: "memo",
          placeholder: t("DashboardPayments.playground.optionalMemo"),
        },
      ],
      expectedResponse: {
        data: {
          transfer: {
            id: exampleTransferId,
            status: "processing",
            signature: "5P7B...",
          },
        },
      },
    },
    {
      id: "list-transfers",
      title: t("DashboardPayments.playground.listTransfers"),
      method: "GET",
      path: "/v1/payments/transfers?status={status}&pageSize={pageSize}",
      pathFields: [
        {
          key: "pageSize",
          label: t("DashboardPayments.playground.resultsPerPage"),
          defaultValue: "25",
        },
        {
          key: "status",
          label: t("DashboardPayments.playground.transferStatus"),
          kind: "select",
          placeholder: t("DashboardPayments.playground.anyStatus"),
          options: (rampProviders.length > 0
            ? PAYMENT_TRANSFER_STATUSES
            : ONCHAIN_TRANSFER_STATUSES
          ).map((status) => ({ label: status, value: status })),
        },
      ],
      bodyFields: [],
      expectedResponse: {
        data:
          transfers.length > 0
            ? transfers.map((transfer) => ({
                id: transfer.id,
                status: transfer.status,
              }))
            : [
                {
                  id: exampleTransferId,
                  status: "confirmed",
                },
              ],
      },
    },
    {
      id: "get-transfer",
      title: t("DashboardPayments.playground.getTransfer"),
      method: "GET",
      path: "/v1/payments/transfers/{transferId}",
      pathFields: [transferIdField],
      bodyFields: [],
      expectedResponse: {
        data: {
          transfer: {
            id: exampleTransferId,
            status: firstTransfer?.status ?? "confirmed",
            signature: "5P7B...",
          },
        },
      },
    },
    {
      id: "create-onramp-quote",
      title: t("DashboardPayments.playground.createOnrampQuote"),
      method: "POST",
      path: "/v1/payments/ramps/onramp/start",
      pathFields: [],
      bodyFields: [
        buildSelectBackedField(
          "provider",
          "provider",
          t("DashboardPayments.playground.selectProvider"),
          rampProviderOptions
        ),
        {
          key: "counterpartyId",
          label: "counterpartyId",
          placeholder: t("DashboardPayments.playground.counterpartyIdPlaceholder"),
          required: true,
        },
        destinationCustodyWalletIdField,
        {
          key: "assetRail",
          label: "assetRail",
          placeholder: t("DashboardPayments.playground.usdc"),
          defaultValue: "usdc.solana",
          required: true,
        },
        {
          key: "fiatCurrency",
          label: "fiatCurrency",
          placeholder: t("DashboardPayments.playground.selectFiatCurrency"),
          kind: "select",
          options: fiatCurrencyOptions,
          defaultValue: "USD",
        },
        {
          key: "fiatAmount",
          label: "fiatAmount",
          placeholder: "250.00",
          defaultValue: "250.00",
          required: true,
        },
      ],
      expectedResponse: {
        data: {
          quote: {
            id: "ramp_quote_example",
            provider: "moonpay",
            status: "pending",
            deliveryMode: "hosted",
            hostedUrl: "https://buy.moonpay.com/session_123",
          },
        },
      },
    },
    {
      id: "create-offramp-quote",
      title: t("DashboardPayments.playground.createOfframpQuote"),
      method: "POST",
      path: "/v1/payments/ramps/offramp/start",
      pathFields: [],
      bodyFields: [
        buildSelectBackedField(
          "provider",
          "provider",
          t("DashboardPayments.playground.selectProvider"),
          rampProviderOptions
        ),
        {
          key: "counterpartyId",
          label: "counterpartyId",
          placeholder: t("DashboardPayments.playground.counterpartyIdPlaceholder"),
          required: true,
        },
        sourceCustodyWalletIdField,
        {
          key: "assetRail",
          label: "assetRail",
          placeholder: t("DashboardPayments.playground.usdc"),
          defaultValue: "usdc.solana",
          required: true,
        },
        {
          key: "fiatCurrency",
          label: "fiatCurrency",
          placeholder: t("DashboardPayments.playground.selectFiatCurrency"),
          kind: "select",
          options: fiatCurrencyOptions,
          defaultValue: "USD",
        },
        {
          key: "cryptoAmount",
          label: "cryptoAmount",
          placeholder: "250.00",
          defaultValue: "250.00",
          required: true,
        },
      ],
      expectedResponse: {
        data: {
          quote: {
            id: "ramp_quote_example",
            provider: "moonpay",
            status: "pending",
            deliveryMode: "hosted",
            hostedUrl: "https://sell.moonpay.com/session_123",
          },
        },
      },
    },
  ];

  return mergeOpenApiPlaygroundEndpoints("payments", curatedEndpoints);
}

const PAYMENT_REQUESTS_PATH = "/v1/payments/requests";

function isPaymentRequestRoute({ path }: ApiPlaygroundEndpointConfig): boolean {
  const base = path.split("?", 1)[0];
  return base === PAYMENT_REQUESTS_PATH || base.startsWith(`${PAYMENT_REQUESTS_PATH}/`);
}

function playgroundOperationKey({ method, path }: ApiPlaygroundEndpointConfig): string {
  return `${method} ${path.split("?", 1)[0]}`;
}

function withGroup(endpoints: ApiPlaygroundEndpointConfig[], group: string) {
  return endpoints.map((endpoint) => ({ ...endpoint, group }));
}

/**
 * The Payments playground's endpoints: payments, then contacts, then payment requests.
 * `payments` carries the generated catalog's operations for the whole payments family,
 * payment requests included; those move to the requests group, after its hand-written
 * forms, so a form with wallet and token pickers wins over the generated entry for
 * the same operation.
 */
export function mergePaymentsPlaygroundSections(
  sections: {
    payments: ApiPlaygroundEndpointConfig[];
    contacts: ApiPlaygroundEndpointConfig[];
    requests: ApiPlaygroundEndpointConfig[];
  },
  groups: { payments: string; contacts: string; requests: string }
): ApiPlaygroundEndpointConfig[] {
  const merged = [
    ...withGroup(
      sections.payments.filter((endpoint) => !isPaymentRequestRoute(endpoint)),
      groups.payments
    ),
    ...withGroup(sections.contacts, groups.contacts),
    ...withGroup(
      [...sections.requests, ...sections.payments.filter(isPaymentRequestRoute)],
      groups.requests
    ),
  ];
  // Catalog entries can repeat across families; the first (curated) one wins.
  const seenIds = new Set<string>();
  const seenOperations = new Set<string>();
  return merged.filter((endpoint) => {
    const operation = playgroundOperationKey(endpoint);
    if (seenIds.has(endpoint.id) || seenOperations.has(operation)) {
      return false;
    }
    seenIds.add(endpoint.id);
    seenOperations.add(operation);
    return true;
  });
}

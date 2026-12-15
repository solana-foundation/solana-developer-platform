import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import type {
  ApiPlaygroundEndpointConfig,
  ApiPlaygroundFieldConfig,
} from "@/components/api-playground-shell";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import type { PaymentRequestTokenOption } from "./payment-requests-page.data";

// Reads never return the link token; only create does.
const exampleRequest = {
  id: "preq_abc123",
  status: "awaiting_payment",
  amount: "10.00",
  token: "EXAMPLE_TOKEN_MINT",
  destinationAddress: "EXAMPLE_WALLET_ADDRESS",
  reference: "EXAMPLE_REFERENCE_ADDRESS",
  expiresAt: "2099-01-01T00:00:00.000Z",
  createdAt: "2026-06-24T12:00:00.000Z",
};
const exampleCreatedRequest = { ...exampleRequest, publicToken: "example-public-token" };

export function buildPaymentRequestsPlaygroundEndpointConfigs(
  wallets: PaymentsDashboardWallet[],
  tokens: PaymentRequestTokenOption[],
  t: (key: MessageKey, values?: TranslationValues) => string
): ApiPlaygroundEndpointConfig[] {
  const walletOptions = wallets.map((wallet) => ({
    value: wallet.walletId,
    label: wallet.label ? wallet.label : wallet.publicKey,
  }));
  const tokenOptions = tokens.map((token) => ({ value: token.mintAddress, label: token.symbol }));

  const firstWallet = walletOptions.at(0);
  const walletField: ApiPlaygroundFieldConfig = firstWallet
    ? {
        key: "walletId",
        label: "walletId",
        kind: "select",
        options: walletOptions,
        defaultValue: firstWallet.value,
        required: true,
      }
    : {
        key: "walletId",
        label: "walletId",
        placeholder: t("DashboardPayments.requests.destinationWalletId"),
        required: true,
      };

  const firstToken = tokenOptions.at(0);
  const tokenField: ApiPlaygroundFieldConfig = firstToken
    ? {
        key: "token",
        label: "token",
        kind: "select",
        options: tokenOptions,
        defaultValue: firstToken.value,
        required: true,
      }
    : {
        key: "token",
        label: "token",
        placeholder: t("DashboardPayments.requests.splMintAddress"),
        required: true,
      };

  return [
    {
      id: "list-payment-requests",
      title: t("DashboardPayments.requests.listRequests"),
      method: "GET",
      path: "/v1/payments/requests",
      pathFields: [],
      bodyFields: [],
      expectedResponse: { paymentRequests: [exampleRequest], total: 1, page: 1, pageSize: 20 },
    },
    {
      id: "create-payment-request",
      title: t("DashboardPayments.requests.createRequest"),
      method: "POST",
      path: "/v1/payments/requests",
      pathFields: [],
      bodyFields: [
        walletField,
        tokenField,
        { key: "amount", label: "amount", placeholder: "10.00", required: true },
        {
          key: "expiresAt",
          label: "expiresAt",
          placeholder: exampleRequest.expiresAt,
        },
      ],
      expectedResponse: exampleCreatedRequest,
    },
  ];
}

import { compareDecimalAmounts, isDecimalString } from "@sdp/solana/amount";
import type { MoonpayRampSettlement, PaymentTransferSummary } from "@sdp/types/payments";
import type { PersistedRampProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { explorerTxUrl } from "@/lib/explorer";
import { formatExactAmount } from "@/lib/token-amount-format";
import { formatDisplayAmount, shortenAddress } from "./payments-overview.utils";

type Translate = (key: MessageKey, values?: TranslationValues) => string;
type RampTransferDirection = "onramp" | "offramp";

interface TransferDetailFieldContext {
  cluster: SolanaCluster;
}

/**
 * One declared detail field. The spec list per provider is the maintained
 * surface — add a field by adding an entry, never by touching the renderer.
 * A field whose accessor returns null is omitted for that transfer.
 */
type TransferDetailFieldSpec<TSettlement> =
  | {
      kind: "text";
      labelKey: MessageKey;
      text: (settlement: TSettlement) => string | null;
    }
  | {
      kind: "link";
      labelKey: MessageKey;
      textKey: MessageKey;
      href: (settlement: TSettlement, context: TransferDetailFieldContext) => string | null;
    }
  | {
      kind: "explorerTx";
      labelKey: MessageKey;
      signature: (settlement: TSettlement) => string | null;
    };

export interface ProviderTransferDetailRow {
  key: MessageKey;
  label: string;
  value: string;
  /** Renders the value as an external link. */
  href?: string;
  copyValue?: string;
  mono?: boolean;
}

function moonpayTrackerUrl(transactionId: string): string {
  return `https://buy.moonpay.com/v2/transaction-tracker?transactionId=${encodeURIComponent(transactionId)}`;
}

const MOONPAY_FIELDS: readonly TransferDetailFieldSpec<MoonpayRampSettlement>[] = [
  {
    kind: "text",
    labelKey: "DashboardPayments.transferDetails.providerFee",
    text: (settlement) =>
      formatExactAmount(String(settlement.feeAmount), undefined, settlement.baseCurrencyCode),
  },
  {
    kind: "text",
    labelKey: "DashboardPayments.transferDetails.networkFee",
    text: (settlement) =>
      settlement.networkFeeAmount > 0
        ? formatExactAmount(
            String(settlement.networkFeeAmount),
            undefined,
            settlement.baseCurrencyCode
          )
        : null,
  },
  {
    kind: "text",
    labelKey: "DashboardPayments.transferDetails.exchangeRate",
    text: (settlement) =>
      settlement.quoteCurrencyAmount > 0
        ? `1 ${settlement.quoteCurrencyCode} = ${formatDisplayAmount(
            (settlement.baseCurrencyAmount / settlement.quoteCurrencyAmount).toFixed(2),
            settlement.baseCurrencyCode
          )}`
        : null,
  },
  {
    kind: "explorerTx",
    labelKey: "DashboardPayments.transferDetails.solanaSignature",
    signature: (settlement) =>
      settlement.cryptoTransactionId === undefined ? null : settlement.cryptoTransactionId,
  },
];

function rowsFromSpecs<TSettlement>(
  specs: readonly TransferDetailFieldSpec<TSettlement>[],
  settlement: TSettlement,
  context: TransferDetailFieldContext,
  t: Translate
): ProviderTransferDetailRow[] {
  const rows: ProviderTransferDetailRow[] = [];
  for (const spec of specs) {
    switch (spec.kind) {
      case "text": {
        const text = spec.text(settlement);
        if (text !== null) {
          rows.push({ key: spec.labelKey, label: t(spec.labelKey), value: text });
        }
        break;
      }
      case "link": {
        const href = spec.href(settlement, context);
        if (href !== null) {
          rows.push({
            key: spec.labelKey,
            label: t(spec.labelKey),
            value: t(spec.textKey),
            href,
          });
        }
        break;
      }
      case "explorerTx": {
        const signature = spec.signature(settlement);
        if (signature !== null) {
          rows.push({
            key: spec.labelKey,
            label: t(spec.labelKey),
            value: shortenAddress(signature),
            href: explorerTxUrl(signature, context.cluster),
            copyValue: signature,
            mono: true,
          });
        }
        break;
      }
      default: {
        const exhaustive: never = spec;
        throw new Error(`Unhandled transfer detail field kind: ${String(exhaustive)}`);
      }
    }
  }
  return rows;
}

type ProviderRowBuilder = (
  transfer: PaymentTransferSummary,
  context: TransferDetailFieldContext,
  t: Translate
) => ProviderTransferDetailRow[];

function moonpayBuilder(
  transfer: PaymentTransferSummary,
  context: TransferDetailFieldContext,
  t: Translate
): ProviderTransferDetailRow[] {
  const settlement = transfer.settlement;
  const receipt: ProviderTransferDetailRow[] = transfer.providerReference
    ? [
        {
          key: "DashboardPayments.transferDetails.receipt",
          label: t("DashboardPayments.transferDetails.receipt"),
          value: t("DashboardPayments.transferDetails.viewReceipt"),
          href: moonpayTrackerUrl(transfer.providerReference),
        },
      ]
    : [];
  const settlementRows =
    settlement !== undefined && settlement.provider === "moonpay"
      ? rowsFromSpecs(MOONPAY_FIELDS, settlement, context, t)
      : [];
  return [...receipt, ...quotedPayoutRows(transfer, t), ...settlementRows];
}

/** A sale's quoted payout, shown beside the provider's reported payout when the two differ. */
function quotedPayoutRows(
  transfer: PaymentTransferSummary,
  t: Translate
): ProviderTransferDetailRow[] {
  const payout = transfer.fiatPayout;
  if (transfer.type !== "offramp" || !payout || !transfer.fiatAmount || !transfer.fiatCurrency) {
    return [];
  }
  const samePayout =
    payout.currency.toUpperCase() === transfer.fiatCurrency.toUpperCase() &&
    isDecimalString(payout.amount) &&
    isDecimalString(transfer.fiatAmount) &&
    compareDecimalAmounts(payout.amount, transfer.fiatAmount) === 0;
  if (samePayout) return [];
  return [
    {
      key: "DashboardPayments.transferDetails.quotedPayout",
      label: t("DashboardPayments.transferDetails.quotedPayout"),
      value: formatExactAmount(transfer.fiatAmount, undefined, transfer.fiatCurrency.toUpperCase()),
    },
  ];
}

/**
 * Detail rows each provider contributes to the transfer modal, keyed by
 * provider and ramp direction. Providers absent here (or directions a
 * provider does not serve) contribute nothing.
 */
const PROVIDER_TRANSFER_DETAIL_FIELDS: Partial<
  Record<PersistedRampProviderId, Partial<Record<RampTransferDirection, ProviderRowBuilder>>>
> = {
  moonpay: { onramp: moonpayBuilder, offramp: moonpayBuilder },
};

/**
 * Resolves the provider-specific detail rows for one transfer.
 *
 * @param transfer - The transfer shown in the detail modal.
 * @param context - The active cluster for link derivation.
 * @param t - Translator for row labels.
 * @returns The rows to render; empty when the provider/direction contributes none.
 */
export function providerTransferDetailRows(
  transfer: PaymentTransferSummary,
  context: TransferDetailFieldContext,
  t: Translate
): ProviderTransferDetailRow[] {
  if (!transfer.provider || (transfer.type !== "onramp" && transfer.type !== "offramp")) {
    return [];
  }
  const builder = PROVIDER_TRANSFER_DETAIL_FIELDS[transfer.provider]?.[transfer.type];
  if (builder === undefined) {
    return [];
  }
  return builder(transfer, context, t);
}

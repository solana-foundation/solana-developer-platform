import {
  MOONPAY_RAMP_SETTLEMENT_STATUSES,
  PAYMENT_TRANSFER_STATUSES,
  PAYMENT_TRANSFER_TYPES,
  RAMP_DELIVERY_MISMATCH_REASONS,
} from "@sdp/types/payments";
import { PERSISTED_RAMP_PROVIDERS } from "@sdp/types/provider-access";
import { PAYMENT_TRANSACTION_KINDS } from "@sdp/types/unified-transactions";
import { z } from "zod";
import type { PaymentTransferDetail } from "./transaction-detail.data";

const moonpaySettlementSchema = z.object({
  provider: z.literal("moonpay"),
  status: z.enum(MOONPAY_RAMP_SETTLEMENT_STATUSES),
  transactionId: z.string(),
  baseCurrencyCode: z.string(),
  baseCurrencyAmount: z.number(),
  quoteCurrencyCode: z.string(),
  quoteCurrencyAmount: z.number(),
  feeAmount: z.number(),
  extraFeeAmount: z.number(),
  networkFeeAmount: z.number(),
  areFeesIncluded: z.boolean(),
  usdRate: z.number(),
  cryptoTransactionId: z.string().optional(),
  failureReason: z.string().optional(),
});

const paymentTransferSchema = z.object({
  id: z.string(),
  custodyWalletId: z.string().nullable(),
  providerWalletId: z.string(),
  status: z.enum(PAYMENT_TRANSFER_STATUSES),
  signature: z.string().nullable(),
  error: z.string().nullable().optional(),
  type: z.enum(PAYMENT_TRANSFER_TYPES).optional(),
  kind: z.enum(PAYMENT_TRANSACTION_KINDS).optional(),
  direction: z.string().optional(),
  source: z.string().optional(),
  destination: z.string().optional(),
  token: z.string().optional(),
  amount: z.string().optional(),
  memo: z.string().optional(),
  rampsMemo: z.record(z.string(), z.string()),
  provider: z.enum(PERSISTED_RAMP_PROVIDERS).optional(),
  counterpartyId: z.string().optional(),
  counterpartyDisplayName: z.string().optional(),
  providerReference: z.string().optional(),
  fireblocks: z
    .object({
      transactionId: z.string().nullable(),
      status: z.string(),
      subStatus: z.string().nullable(),
    })
    .optional(),
  deliveryMode: z.enum(["manual_instructions", "hosted", "session_widget"]).optional(),
  fiatCurrency: z.string().optional(),
  fiatAmount: z.string().optional(),
  settlement: moonpaySettlementSchema.optional(),
  cryptoDeposit: z.object({ destinationAddress: z.string(), amount: z.string() }).optional(),
  fiatPayout: z
    .object({ amount: z.string(), currency: z.string(), reportedAt: z.string().optional() })
    .optional(),
  deliveryMismatch: z
    .object({
      reason: z.enum(RAMP_DELIVERY_MISMATCH_REASONS),
      checkedAt: z.string(),
      reportedAmount: z.string().optional(),
      observedAmount: z.string().optional(),
    })
    .optional(),
  confirmedAt: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  fee: z.number().nullable().optional(),
}) satisfies z.ZodType<PaymentTransferDetail>;

export const paymentTransferDataSchema = z.object({ transfer: paymentTransferSchema });

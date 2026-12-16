import { PRIVY_ACTION_STATUSES, PRIVY_INTENT_STATUSES } from "@sdp/types/custody-proposals";
import {
  isRampTransferType,
  type ListPaymentSubscriptionCollectionAttemptsResponse,
  type PaymentSubscriptionCollectionAttempt,
  type PaymentSubscriptionCollectionAttemptStatus,
  type RampCryptoDeposit,
  type RampFiatPayout,
  type RampTransferSettlement,
} from "@sdp/types/payments";
import { isRetiredRampProviderId, type PersistedRampProviderId } from "@sdp/types/provider-access";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import type {
  ListPaymentSubscriptionCollectionAttemptsResult,
  PaymentSubscriptionCollectionAttemptRow,
} from "@/db/repositories/payment-subscriptions.repository";
import type {
  FireblocksPaymentTransferRow,
  PaymentTransferRow as TransferRow,
} from "@/db/repositories/payments.repository";
import { badRequestQuery, internalError } from "@/lib/errors";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/payments/context";
import { listSubscriptionCollectionAttemptsQuerySchema } from "@/routes/payments/schemas";
import { isFireblocksTransfer } from "@/services/payments/fireblocks-transfer";
import {
  currentProviderSettlement,
  readDeliveryMismatch,
} from "@/services/payments/ramp-provider-settlement";

/** The stored provider reference for a ramp transfer, including retired providers. */
function rampProviderReference(row: TransferRow): string | undefined {
  if (row.provider === null) {
    throw internalError("Ramp transfer is missing provider.");
  }
  return row.provider_reference ?? undefined;
}

/**
 * The settlement a ramp transfer row presents. A retired provider's settlement
 * shape left the response contract with its code, so its rows read without
 * one; the stored value stays in `provider_data`.
 *
 * @param provider - The transfer's ramp provider.
 * @param providerData - The transfer row's stored provider data.
 * @returns The settlement to present, or undefined when there is none to show.
 */
function rampTransferSettlement(
  provider: PersistedRampProviderId,
  providerData: TransferRow["provider_data"]
): RampTransferSettlement | undefined {
  if (isRetiredRampProviderId(provider)) {
    return undefined;
  }
  // SAFETY: `provider_data.settlement` is only ever written from a live
  // provider's typed settlement event (`applyRampSettlementEvent`).
  return providerData.settlement as RampTransferSettlement | undefined;
}

/**
 * The fiat an off-ramp's provider reports paying out, from its settlement for
 * the transfer's current reference. Omitted until the provider names both the
 * amount and its currency.
 */
function rampFiatPayout(row: TransferRow): RampFiatPayout | undefined {
  if (row.type !== "offramp") return undefined;
  const settled = currentProviderSettlement(row);
  if (settled?.receivedAmount === undefined || settled.receivedCurrency === undefined) {
    return undefined;
  }
  const payout: RampFiatPayout = {
    amount: settled.receivedAmount,
    currency: settled.receivedCurrency,
  };
  if (settled.observedAt) {
    payout.reportedAt = normalizeStoredTimestamp(settled.observedAt);
  }
  return payout;
}

function fireblocksTransferStatus(row: FireblocksPaymentTransferRow) {
  return {
    transactionId: row.provider_reference,
    // The provider has reported no status yet.
    status: row.proposal.providerStatus ?? "SUBMISSION_PENDING",
    subStatus: row.proposal.providerSubStatus,
  };
}

const privyStatusSchema = z.union([z.enum(PRIVY_INTENT_STATUSES), z.enum(PRIVY_ACTION_STATUSES)]);
function privyTransferStatus(proposal: NonNullable<TransferRow["proposal"]>) {
  const { phase } = proposal;
  switch (phase) {
    case "unsent":
    case "submitting":
    case "not_sent":
      return phase;
    case "pending":
    case "executing":
    case "completed":
    case "failed":
    case "cancelled":
      return privyStatusSchema.parse(proposal.providerStatus);
    case "signed":
    case "absent":
    case "never_accepted":
      throw new Error(`Invalid Privy transfer phase: ${phase}`);
    default: {
      const unhandled: never = phase;
      throw new Error(`Unknown transfer phase: ${unhandled}`);
    }
  }
}

export function mapTransferRow(row: TransferRow) {
  const base = {
    id: row.id,
    organizationId: row.organization_id,
    custodyWalletId: row.custody_wallet_id,
    providerWalletId: row.wallet_id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    type: row.type,
    kind: row.kind,
    direction: row.direction,
    status: row.status,
    signature: row.signature,
    // A batch chunk's signed bytes stay server-side; readers get the signature (HOO-2344).
    serializedTx: row.type === "transfer_batch" ? null : row.serialized_tx,
    slot: row.slot,
    blockTime: normalizeNullableStoredTimestamp(row.block_time),
    confirmedAt: normalizeNullableStoredTimestamp(row.confirmed_at) ?? undefined,
    fee: row.fee,
    error: row.error,
    ...(row.proposal?.provider === "privy" && {
      privy: {
        intentId: row.provider_reference,
        status: privyTransferStatus(row.proposal),
      },
    }),
    fireblocks: isFireblocksTransfer(row) ? fireblocksTransferStatus(row) : undefined,
    ...(row.initiated_by_key_id
      ? {
          initiatedBy: {
            type: "api_key",
            id: row.initiated_by_key_id,
          },
        }
      : {}),
    ...(row.source_address ? { source: row.source_address } : {}),
    ...(row.destination_address ? { destination: row.destination_address } : {}),
    ...(row.counterparty_id ? { counterpartyId: row.counterparty_id } : {}),
    ...(row.counterparty_display_name
      ? { counterpartyDisplayName: row.counterparty_display_name }
      : {}),
    ...(row.memo ? { memo: row.memo } : {}),
    rampsMemo: row.ramps_memo,
    token: row.token,
    ...(row.amount ? { amount: row.amount } : {}),
    createdAt: normalizeStoredTimestamp(row.created_at),
    updatedAt: normalizeStoredTimestamp(row.updated_at),
  };

  if (!isRampTransferType(row.type)) {
    return base;
  }

  if (!row.provider) {
    throw internalError("Ramp transfer is missing provider.");
  }

  const settlement = rampTransferSettlement(row.provider, row.provider_data);
  const cryptoDeposit = row.provider_data.cryptoDeposit as RampCryptoDeposit | null | undefined;
  const providerReference = rampProviderReference(row);
  const deliveryMismatch = readDeliveryMismatch(row.provider_data);
  return {
    ...base,
    provider: row.provider,
    ...(providerReference ? { providerReference } : {}),
    ...(row.delivery_mode ? { deliveryMode: row.delivery_mode } : {}),
    ...(row.fiat_currency ? { fiatCurrency: row.fiat_currency } : {}),
    ...(row.fiat_amount ? { fiatAmount: row.fiat_amount } : {}),
    ...(settlement ? { settlement } : {}),
    ...(cryptoDeposit ? { cryptoDeposit } : {}),
    fiatPayout: rampFiatPayout(row),
    deliveryMismatch: deliveryMismatch && {
      ...deliveryMismatch,
      checkedAt: normalizeStoredTimestamp(deliveryMismatch.checkedAt),
    },
  };
}

export function mapCollectionAttemptRow(
  row: PaymentSubscriptionCollectionAttemptRow
): PaymentSubscriptionCollectionAttempt {
  const metadata = row.metadata;
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    subscriptionId: row.subscription_id,
    transferId: row.transfer_id,
    token: row.token,
    amount: row.amount,
    dueAt: normalizeStoredTimestamp(row.due_at),
    attemptedAt: normalizeNullableStoredTimestamp(row.attempted_at),
    status: row.status,
    signature: row.signature,
    error: row.error,
    metadata:
      metadata.source === "retry"
        ? { ...metadata, retryAfterAt: normalizeStoredTimestamp(metadata.retryAfterAt) }
        : metadata,
    createdAt: normalizeStoredTimestamp(row.created_at),
    updatedAt: normalizeStoredTimestamp(row.updated_at),
  };
}

/** One page of a collection-attempt list, as a repository reads it. */
export interface CollectionAttemptsPageQuery {
  status?: PaymentSubscriptionCollectionAttemptStatus;
  limit: number;
  offset: number;
}

/**
 * Answers a collection-attempt list request: parses the status and paging query, reads one page
 * through `readPage`, and responds in the collection-attempt list contract. The query is parsed
 * before `readPage` runs, so a malformed query answers 400 before any lookup.
 *
 * @param c - Request context carrying the list query.
 * @param readPage - Resolves the parent the attempts belong to (raising 404 when the caller cannot
 *   see it) and reads the requested page of its attempts.
 * @returns The JSON response holding the page, its total, and the page parameters.
 */
export async function respondWithCollectionAttemptsPage(
  c: AppContext,
  readPage: (
    page: CollectionAttemptsPageQuery
  ) => Promise<ListPaymentSubscriptionCollectionAttemptsResult>
) {
  const parsed = listSubscriptionCollectionAttemptsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    throw badRequestQuery({ errors: z.treeifyError(parsed.error) });
  }

  const { page, pageSize, status } = parsed.data;
  const { rows, total } = await readPage({
    status,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });

  const response: ListPaymentSubscriptionCollectionAttemptsResponse = {
    collectionAttempts: rows.map(mapCollectionAttemptRow),
    total,
    page,
    pageSize,
  };
  return success(c, response);
}

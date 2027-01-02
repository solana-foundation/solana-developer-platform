import { currentClusterScope } from "@sdp/rpc/scope";
import { assertValidAddress } from "@sdp/solana/address";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { isPaymentRequestPayableAt } from "@sdp/types/payments";
import { getSdpDocsOrigin } from "@sdp/types/site";
import { encodeURL } from "@solana/pay";
import type { Context } from "hono";
import type { z } from "zod";
import { getDb } from "@/db/client";
import { badRequest, rateLimited } from "@/lib/errors";
import {
  assertMoneyStartAdmitted,
  decideMovement,
  readMovementFactsWith,
} from "@/lib/money-admission";
import { wireCluster } from "@/lib/wire-cluster";
import type { ValidatedContext } from "@/middleware/validate";
import { resolveTokenLabel } from "@/routes/payments/token-accounts";
import {
  issuePaymentRequestTransaction,
  readIssuedTransferTerms,
} from "@/services/payments/payment-request-sponsorship";
import {
  isPaymentRequestExpired,
  reconcilePaymentRequest,
} from "@/services/payments/payment-requests";
import { loadPaymentMint } from "@/services/payments/token-amount";
import { quotePaymentRequestTransfer } from "@/services/payments/transfer-fee";
import type { Env } from "@/types/env";
import { findPaymentRequest } from "./context";
import type { transactionRequestBodySchema, transactionRequestQuerySchema } from "./schemas";

const REQUEST_LABEL = "Solana Developer Platform";
/** The Solana Pay link's query parameter naming the total the payment page showed. */
const PAY_LINK_DEBIT_PARAM = "debit" satisfies keyof z.infer<typeof transactionRequestQuerySchema>;
const REQUEST_ICON = `${getSdpDocsOrigin()}/icon.svg`;

/**
 * Whether the transaction request would admit this payment now: the same
 * decision and single read as its `assertMoneyStartAdmitted`, without the
 * refusal event, so a suspended or deleted organization, a production request
 * without the entitlement, or a disabled `payments.pay_request` withholds the
 * link the wallet would then be refused (HOO-2009). Runs under the request's
 * own money principal, set by `paymentRequestScope`.
 */
async function paymentMayStart(
  env: Env,
  scope: { organizationId: string; projectId: string }
): Promise<boolean> {
  const subject = { custodyWalletId: null };
  const facts = await readMovementFactsWith(
    getDb(env),
    env,
    scope,
    "payments.pay_request",
    subject
  );
  return decideMovement("payments.pay_request", facts, subject).admitted;
}

/**
 * The public view of a payment request, with the Solana Pay transaction-request link while it
 * can still be paid.
 *
 * @param c - The request context, under `paymentRequestScope`.
 * @returns The request's amount, token, recipient, status, and Solana Pay URL (null while the
 *   request cannot be paid, including while the transaction request would refuse it).
 */
export async function getPaymentRequest(c: Context<{ Bindings: Env }, "/:token">) {
  const request = await findPaymentRequest(c.env, c.req.param("token"));

  const expired = isPaymentRequestExpired(request.expires_at);
  const status = expired && request.status === "awaiting_payment" ? "expired" : request.status;
  const payable =
    isPaymentRequestPayableAt(
      { status: request.status, expiresAt: request.expires_at },
      Date.now()
    ) &&
    request.custody_wallet_id !== null &&
    request.project_id !== null &&
    (await paymentMayStart(c.env, {
      organizationId: request.organization_id,
      projectId: request.project_id,
    }));

  // Only an open request quotes what its payer sends; a closed one previews nothing.
  const terms = payable ? await quotePaymentRequestTransfer(request) : null;

  let solanaPayUrl: string | null = null;
  if (terms !== null) {
    const link = new URL(`/pay/${c.req.param("token")}/tx`, c.req.url);
    link.protocol = "https:";
    // The link carries the total this page shows; the transaction request refuses a different one.
    link.searchParams.set(PAY_LINK_DEBIT_PARAM, terms.payerAmount);
    solanaPayUrl = encodeURL({ link }).toString();
  }

  return c.json({
    amount: request.amount,
    // The token's own transfer fee the payer sends on top of `amount` (null when it charges none),
    // and the payer's total; both null while the request cannot be paid.
    transferFee: terms?.fee ?? null,
    payerAmount: terms?.payerAmount ?? null,
    token: request.token,
    tokenSymbol: resolveTokenLabel(request.token),
    recipient: request.destination_address,
    reference: request.reference,
    status,
    expiresAt: request.expires_at,
    network: wireCluster(currentClusterScope().cluster),
    solanaPayUrl,
  });
}

/**
 * The Solana Pay transaction-request metadata a wallet shows before it posts its account.
 *
 * @param c - The request context.
 * @returns The label and icon.
 */
export function getTransactionMetadata(c: Context<{ Bindings: Env }, "/:token/tx">) {
  return c.json({ label: REQUEST_LABEL, icon: REQUEST_ICON });
}

/**
 * The Solana Pay transaction request: the fee-sponsored transfer the posting wallet signs.
 *
 * @param c - The request context, under `paymentRequestScope` with a validated body.
 * @returns The partially signed transaction and the message the wallet shows.
 * @throws AppError `BAD_REQUEST` when the request is no longer payable.
 * @throws AppError `RATE_LIMITED`, with `Retry-After`, while another payer's claim, or a claim
 *   built under other terms, is live.
 * @throws AppError `CONFLICT` when the link's `debit` is not the total the payer would now send.
 */
export async function createSponsoredTransaction(
  c: ValidatedContext<{
    json: typeof transactionRequestBodySchema;
    query: typeof transactionRequestQuerySchema;
  }>
) {
  const { token } = c.req.param();
  const existing = await findPaymentRequest(c.env, token);
  const request = await reconcilePaymentRequest(c.env, existing, (seconds) =>
    c.header("Retry-After", String(seconds))
  );
  if (
    !isPaymentRequestPayableAt(
      { status: request.status, expiresAt: request.expires_at },
      Date.now()
    )
  ) {
    throw badRequest("Payment request is no longer payable");
  }
  if (!request.project_id) {
    throw badRequest("Payment request is not eligible for sponsored fees");
  }
  // `/pay` sponsors without an authenticated actor, so it admits the money
  // movement itself: a production request stops being sponsored once its
  // organization loses the production entitlement (APE-351), and a deleted
  // organization's requests stop being sponsored at all (HOO-1955).
  await assertMoneyStartAdmitted(
    c.env,
    { organizationId: request.organization_id, projectId: request.project_id },
    { surface: "http", movement: "payments.pay_request", subjectId: request.id },
    { custodyWalletId: null }
  );

  const sponsored = await issuePaymentRequestTransaction(c, {
    request: { ...request, project_id: request.project_id },
    payer: assertValidAddress(c.req.valid("json").account, "account"),
    recipient: assertValidAddress(request.destination_address, "destinationAddress"),
    reference: assertValidAddress(request.reference, "reference"),
    expectedDebit: c.req.valid("query").debit,
  });
  if (sponsored.kind === "held") {
    c.header("Retry-After", String(sponsored.retryAfterSeconds));
    throw rateLimited(
      "This payment request's current sponsored transaction is held until it expires; retry"
    );
  }
  return c.json({
    transaction: sponsored.transaction,
    message: await walletMessage(request, sponsored.transaction),
  });
}

/**
 * The message a wallet shows with the transaction, read from the transfer that transaction makes,
 * so a replayed claim is described by its own amounts.
 */
async function walletMessage(
  request: { token: string; amount: string },
  transactionBase64: string
): Promise<string> {
  const symbol = resolveTokenLabel(request.token);
  const issued = readIssuedTransferTerms(transactionBase64);
  if (issued.fee === 0n) return `Pay ${request.amount} ${symbol} to ${REQUEST_LABEL}`;
  const { decimals } = await loadPaymentMint(assertValidAddress(request.token, "token"));
  const debit = formatDecimalAmount(issued.debit, decimals);
  const fee = formatDecimalAmount(issued.fee, decimals);
  return `Pay ${debit} ${symbol} (${request.amount} plus a ${fee} ${symbol} token transfer fee) to ${REQUEST_LABEL}`;
}

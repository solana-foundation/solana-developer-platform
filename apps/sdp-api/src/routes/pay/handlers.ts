import { currentClusterScope } from "@sdp/rpc/scope";
import { assertValidAddress } from "@sdp/solana/address";
import { isPaymentRequestPayableAt } from "@sdp/types/payments";
import { getSdpDocsOrigin } from "@sdp/types/site";
import { encodeURL } from "@solana/pay";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { badRequest, rateLimited } from "@/lib/errors";
import {
  assertMoneyStartAdmitted,
  decideMovement,
  readMovementFactsWith,
} from "@/lib/money-admission";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { resolveTokenLabel } from "@/routes/payments/token-accounts";
import { issuePaymentRequestTransaction } from "@/services/payments/payment-request-sponsorship";
import {
  isPaymentRequestExpired,
  reconcilePaymentRequest,
} from "@/services/payments/payment-requests";
import { quotePaymentRequestTransfer } from "@/services/payments/transfer-fee";
import type { Env } from "@/types/env";
import { findPaymentRequest } from "./context";
import type { transactionRequestBodySchema } from "./schemas";

const REQUEST_LABEL = "Solana Developer Platform";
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

  // Only an open request reads its mint's fee: a closed one shows what it asked for.
  const transfer = payable
    ? await quotePaymentRequestTransfer(request)
    : { fee: null, gross: null };

  let solanaPayUrl: string | null = null;
  if (payable) {
    const link = new URL(`/pay/${c.req.param("token")}/tx`, c.req.url);
    link.protocol = "https:";
    solanaPayUrl = encodeURL({ link }).toString();
  }

  return c.json({
    amount: request.amount,
    // The token's own transfer fee the payer sends on top of `amount`, and their total; null when
    // the token charges none.
    transferFee: transfer.fee,
    payerAmount: transfer.gross ?? request.amount,
    token: request.token,
    tokenSymbol: resolveTokenLabel(request.token),
    recipient: request.destination_address,
    reference: request.reference,
    status,
    expiresAt: request.expires_at,
    network: currentClusterScope().cluster,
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
 * @throws AppError `RATE_LIMITED`, with `Retry-After`, while another payer's claim is live.
 */
export async function createSponsoredTransaction(
  c: ValidatedBodyContext<typeof transactionRequestBodySchema>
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
  });
  if (sponsored.kind === "held") {
    c.header("Retry-After", String(sponsored.retryAfterSeconds));
    throw rateLimited("Another payer holds this payment request's sponsored transaction");
  }
  const symbol = resolveTokenLabel(request.token);
  const { fee, gross } = await quotePaymentRequestTransfer(request);
  return c.json({
    transaction: sponsored.transaction,
    message:
      fee === null
        ? `Pay ${request.amount} ${symbol} to ${REQUEST_LABEL}`
        : `Pay ${gross} ${symbol} (${request.amount} plus a ${fee} ${symbol} token transfer fee) to ${REQUEST_LABEL}`,
  });
}

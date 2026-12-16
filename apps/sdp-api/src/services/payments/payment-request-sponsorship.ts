import { FeePaymentError } from "@sdp/fee-payment/port";
import { hashString } from "@sdp/payments/hash";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getRecentBlockhash } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import { parseTokenAmount } from "@sdp/solana/amount";
import {
  buildTransactionMessage,
  transactionVersionForSigners,
} from "@sdp/solana/transaction-message";
import {
  isPayablePaymentRequestStatus,
  isPaymentRequestPayableAt,
  type PaymentRequestStatus,
} from "@sdp/types/payments";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import {
  type AccountMeta,
  AccountRole,
  type Address,
  address,
  type Blockhash,
  compileTransaction,
  createNoopSigner,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getInstructionsFromCompiledTransactionMessage,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  type Instruction,
} from "@solana/kit";
import {
  getTransferSolInstruction,
  getTransferSolInstructionDataDecoder,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  getTransferCheckedInstructionDataDecoder,
  getTransferCheckedWithFeeInstructionDataDecoder,
  TOKEN_2022_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_CHECKED_WITH_FEE_DISCRIMINATOR,
  TRANSFER_CHECKED_WITH_FEE_TRANSFER_FEE_DISCRIMINATOR,
} from "@solana-program/token-2022";
import type { Context } from "hono";
import { z } from "zod";
import { getDb } from "@/db/client";
import type { PaymentRequestRow } from "@/db/repositories/payment-requests.repository";
import { createSystemPaymentRequestsRepository } from "@/db/repositories/repository-factory";
import { notifyWalletChannel, WALLET_WATCH_CHANNEL } from "@/db/wallet-watch-notifications";
import { AppError, badRequest, conflict, internalError, rateLimited } from "@/lib/errors";
import { enforceRateLimit } from "@/middleware/rate-limit";
import { buildSplTransferInstructions } from "@/routes/payments/token-accounts";
import { getLogger } from "@/runtime/logger";
import { AuditService } from "@/services/audit.service";
import { isPaymentRequestExpired } from "@/services/payments/payment-requests";
import { assertNoSolRentShortfall } from "@/services/payments/sol-rent-minimum";
import { loadPaymentMint } from "@/services/payments/token-amount";
import {
  type PaymentRequestTransferTerms,
  quotePaymentRequestTransfer,
} from "@/services/payments/transfer-fee";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
  type SponsorshipFeePayment,
} from "@/services/sponsorship.service";
import { sponsoredMessageDigest } from "@/services/sponsorship-budget.service";
import type { Env } from "@/types/env";

/**
 * Sponsor signatures one payment request may ask Kora for per hour. A request is paid once, so its
 * payer needs one or two; a claim lasts one blockhash lifetime, and every signature counts against
 * Kora's quota and reserves budget whether or not it lands. Six leaves a payer room to retry a
 * failed or expired transaction.
 *
 * Counted in the shared sliding window, which holds each UTC clock hour to six exactly (at most
 * 144 a day, against Kora's fixed UTC-day quota). Its estimate of the previous hour decays across
 * the next, so a run of signatures straddling an hour boundary can reach twelve within 60 minutes.
 */
export const PAY_SPONSOR_SIGNATURES_PER_HOUR = 6;
const PAY_SPONSOR_SIGNATURE_WINDOW_MS = 3_600_000;

/** A payment request whose Project is known: the only kind `/pay` sponsors. */
export type PayablePaymentRequest = PaymentRequestRow & { project_id: string };

/**
 * What a payer scanning a payment request gets: the sponsored transaction to sign, or how long
 * another payer's live claim on the request still holds.
 */
const sponsoredPaymentTransactionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("signed"), transaction: z.string() }),
  z.object({ kind: z.literal("held"), retryAfterSeconds: z.number().int().positive() }),
]);

export type SponsoredPaymentTransaction = z.infer<typeof sponsoredPaymentTransactionSchema>;

/**
 * A claim is served or signed only while its request is still awaiting payment, as of the read
 * that loaded the claim: the payable snapshot `/pay` started from can be stale by then.
 */
function assertClaimRequestAwaitingPayment(claim: { requestStatus: PaymentRequestStatus }): void {
  if (!isPayablePaymentRequestStatus(claim.requestStatus)) {
    throw badRequest("Payment request is no longer payable");
  }
}

function assertNotExpired(request: PaymentRequestRow): void {
  if (isPaymentRequestExpired(request.expires_at)) {
    throw badRequest("Payment request is no longer payable");
  }
}

/** Saved claims retain their original sponsor even after the configured signer rotates. */
function assertSavedPayerIsNotSponsor(payer: Address, unsignedBase64: string): void {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(unsignedBase64));
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (payer === message.staticAccounts[0]) {
    throw badRequest("Payment payer cannot be the fee sponsor");
  }
}

/**
 * Issue the fee-sponsored transaction a payer signs to settle a payment request. One sponsored
 * transaction per blockhash window, claimed on the request row. Everyone who scans while a claim
 * is live gets the claimed payer's candidate back, or a hold; a claim is never released early
 * because a signed transaction is a bearer instrument until its blockhash expires, and two live
 * ones would double the sponsor's exposure.
 *
 * @param c - The request context, under the payment request's cluster scope (it builds and reads
 *   on that cluster), for the bindings and the sponsor-signature audit entry.
 * @param params - The payable request and the parties to the transfer.
 * @param params.request - The reconciled, payable payment request; its Project sponsors.
 * @param params.payer - The account that pays and signs client-side.
 * @param params.recipient - The request's destination address.
 * @param params.reference - The request's Solana Pay reference account.
 * @returns The partially signed transaction, or the hold another payer's live claim places.
 * @throws AppError `RATE_LIMITED` when the claim is lost with no live claim to serve, a
 *   concurrent claim superseded this one, or the request has asked for
 *   its `PAY_SPONSOR_SIGNATURES_PER_HOUR` sponsor signatures for the sliding window.
 * @throws AppError `SERVICE_UNAVAILABLE` when the signature counter store is unavailable.
 * @throws AppError `BAD_REQUEST` when the payer is the sponsor, a SOL amount is not positive, or
 *   the request stopped being payable (canceled, paid or expired) before its claim is taken,
 *   served or signed.
 */
export async function issuePaymentRequestTransaction(
  c: Context<{ Bindings: Env }>,
  params: {
    request: PayablePaymentRequest;
    payer: Address;
    recipient: Address;
    reference: Address;
    /** The total the payer was shown (the link's `debit`), or undefined when the link has none. */
    expectedDebit: string | undefined;
  }
): Promise<SponsoredPaymentTransaction> {
  const issued = await issueSponsoredTransaction(c, params);
  // The deadline can pass while storing a signature or reading a concurrent one.
  assertNotExpired(params.request);
  // Every signed answer, a replay of saved bytes included, renews the watch: a payer retrying
  // after a watcher restart still settles on the wake, not the slow poll.
  if (issued.kind === "signed") leaseDestinationWatch(c.env, params.request);
  return issued;
}

async function issueSponsoredTransaction(
  c: Context<{ Bindings: Env }>,
  params: {
    request: PayablePaymentRequest;
    payer: Address;
    recipient: Address;
    reference: Address;
    expectedDebit: string | undefined;
  }
): Promise<SponsoredPaymentTransaction> {
  const { request, payer } = params;
  const repository = createSystemPaymentRequestsRepository(c.env);
  const rpc = createClusterRpc();
  const currentBlockHeight = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
  // One quote per post: the debit check, a saved claim's check and a fresh build all use it.
  const terms = await quotePaymentRequestTransfer(request);
  assertDebitMatchesTerms(params.expectedDebit, terms);

  const serveLiveClaim = async (): Promise<SponsoredPaymentTransaction | null> => {
    const claim = await repository.getSponsoredTransactionClaim(request.id);
    if (claim === null) {
      return null;
    }
    // A request another payment settled keeps its claim columns; they are never served again.
    assertClaimRequestAwaitingPayment(claim);
    if (claim.lastValidBlockHeight < currentBlockHeight) {
      return null;
    }
    assertNotExpired(request);
    const heldUntilClaimExpires = (): SponsoredPaymentTransaction => {
      const retryAfterSeconds = Math.ceil(
        Number(claim.lastValidBlockHeight - currentBlockHeight) * 0.4
      );
      return { kind: "held", retryAfterSeconds: Math.max(retryAfterSeconds, 1) };
    };
    if (claim.account !== payer) {
      return heldUntilClaimExpires();
    }
    // A claim built under other terms (a fee that changed since, or an older build) is never
    // signed or replayed: it waits out its blockhash and the next post builds afresh.
    if (!transferMatchesTerms(readIssuedTransferTerms(claim.unsignedTransaction), terms)) {
      return heldUntilClaimExpires();
    }
    // Check the saved fee payer, including across sponsor rotations, before
    // signing an old claim or replaying bytes signed before this admission rule.
    assertSavedPayerIsNotSponsor(payer, claim.unsignedTransaction);
    if (claim.signedTransaction !== null) {
      return { kind: "signed", transaction: claim.signedTransaction };
    }
    return signAndStore(claim.unsignedTransaction);
  };

  // Counted once per call, only once the payer and transaction are valid: before a fresh claim
  // is taken, or before a stored unsigned claim is signed. A post the checks refuse never counts.
  // A claim lost to a concurrent payer still counts, which only under-admits. Replays of signed
  // bytes never reach it.
  let signatureAdmitted = false;
  const admitSponsorSignature = async (): Promise<void> => {
    if (signatureAdmitted) return;
    signatureAdmitted = true;
    await enforceRateLimit(
      c,
      `pay-sponsor-signature:request:${request.id}`,
      PAY_SPONSOR_SIGNATURES_PER_HOUR,
      { failClosed: true, windowMs: PAY_SPONSOR_SIGNATURE_WINDOW_MS, metricTier: "pay_sponsor" }
    );
  };

  let feePaymentInstance: SponsorshipFeePayment | null = null;
  const getFeePayment = async () => {
    feePaymentInstance ??= createSponsorshipFeePayment<"payments">(
      c.env,
      await resolveProjectSponsorshipScope(c.env, {
        organizationId: request.organization_id,
        projectId: request.project_id,
        // Kora's daily quota is keyed per payment request, so each request has its own and the
        // wallet's other sponsored flows keep theirs.
        actor: { type: "payment_request", id: request.id },
      }),
      "payments.pay_request",
      // No custody wallet signs a `/pay` transaction: the payer signs it.
      { custodyWalletId: null }
    );
    return feePaymentInstance;
  };

  const signAndStore = async (unsignedBase64: string): Promise<SponsoredPaymentTransaction> => {
    assertNotExpired(request);
    await admitSponsorSignature();
    const feePayment = await getFeePayment();
    // Read fresh right before the sponsor signs: the request may have settled or been reclaimed
    // since the claim was taken. The signature write is fenced the same way, for a payment that
    // lands while the sponsor signs.
    const current = await repository.getSponsoredTransactionClaim(request.id);
    if (current !== null) {
      assertClaimRequestAwaitingPayment(current);
    }
    if (
      current === null ||
      current.account !== payer ||
      current.unsignedTransaction !== unsignedBase64
    ) {
      throw rateLimited("This payment request's sponsored transaction was superseded; retry");
    }
    // A concurrent post from the same payer already signed these bytes: serve them.
    if (current.signedTransaction !== null) {
      return { kind: "signed", transaction: current.signedTransaction };
    }
    const unsignedBytes = new Uint8Array(getBase64Encoder().encode(unsignedBase64));
    // The intent is durable before signAsFeePayer reserves budget and Kora
    // signs, so no reservation can exist without its audit record.
    const auditService = new AuditService(getDb(c.env));
    const auditIntent = await auditService.beginCritical(c, {
      // The payer is an anonymous third party: keep their network only.
      anonymousRequester: true,
      organizationId: request.organization_id,
      action: "sign",
      resourceType: "payment_request",
      resourceId: request.id,
      metadata: {
        organizationId: request.organization_id,
        projectId: request.project_id,
        sponsoredAccount: payer,
        amount: request.amount,
        // Named tokenMint: a bare "token" key is scrubbed as a credential by
        // the audit redaction policy, and a mint address is not a secret.
        tokenMint: request.token,
        destination: request.destination_address,
        walletId: request.wallet_id,
        transactionDigest: sponsoredMessageDigest(
          getTransactionDecoder().decode(unsignedBytes).messageBytes
        ),
        claimHash: await hashString(unsignedBase64),
      },
    });
    let sponsored: Uint8Array;
    try {
      assertNotExpired(request);
      sponsored = await feePayment.signAsFeePayer(unsignedBytes);
    } catch (error) {
      await auditService.completeCritical(c, auditIntent, {
        status: "failure",
        // A code, never the message: Kora and RPC error text can carry provider context the
        // audit scrubber does not decode.
        metadata: {
          errorCode:
            error instanceof FeePaymentError || error instanceof AppError
              ? error.code
              : "UNCLASSIFIED_ERROR",
        },
      });
      throw error;
    }
    // /pay bytes are partially signed by design: the payer signs client-side.
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(sponsored));
    const signedBase64 = getBase64Decoder().decode(sponsored);
    await auditService.completeCritical(c, auditIntent, { metadata: { signature } });
    // A late signature still consumed sponsor budget and belongs in the audit log.
    assertNotExpired(request);
    const stored = await repository.storeSponsoredTransactionSignature({
      requestId: request.id,
      account: payer,
      unsignedTransaction: unsignedBase64,
      signedTransaction: signedBase64,
    });
    if (!stored) {
      assertNotExpired(request);
      const superseding = await repository.getSponsoredTransactionClaim(request.id);
      if (superseding !== null) {
        assertClaimRequestAwaitingPayment(superseding);
      }
      const heightNow = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
      if (
        superseding !== null &&
        superseding.lastValidBlockHeight >= heightNow &&
        superseding.account === payer &&
        superseding.signedTransaction !== null
      ) {
        assertSavedPayerIsNotSponsor(payer, superseding.unsignedTransaction);
        return { kind: "signed", transaction: superseding.signedTransaction };
      }
      throw rateLimited("This payment request's sponsored transaction was superseded; retry");
    }
    return { kind: "signed", transaction: signedBase64 };
  };

  const served = await serveLiveClaim();
  if (served) {
    return served;
  }

  const feePayment = await getFeePayment();
  const feePayer = await feePayment.getFeePayer();
  if (payer === feePayer) {
    throw badRequest("Payment payer cannot be the fee sponsor");
  }
  const { blockhash, lastValidBlockHeight } = await getRecentBlockhash(rpc, "confirmed");
  const unsignedBase64 = await buildPaymentTransaction({
    ...params,
    terms,
    feePayer,
    blockhash,
    lastValidBlockHeight,
  });
  await admitSponsorSignature();

  const claimed = await repository.claimSponsoredTransactionWindow({
    requestId: request.id,
    account: payer,
    unsignedTransaction: unsignedBase64,
    lastValidBlockHeight,
    currentBlockHeight,
  });
  if (!claimed) {
    // The claim refuses a request that stopped being open, a cancel above all, as well as one
    // another payer holds: only a request still open is answered with that payer's hold.
    const current = await repository.getPaymentRequestById({
      requestId: request.id,
      organizationId: request.organization_id,
      projectId: request.project_id,
    });
    if (
      current === null ||
      !isPaymentRequestPayableAt(
        { status: current.status, expiresAt: current.expires_at },
        Date.now()
      )
    ) {
      throw badRequest("Payment request is no longer payable");
    }
    const winner = await serveLiveClaim();
    if (winner) {
      return winner;
    }
    throw rateLimited("Another payer holds this payment request's sponsored transaction");
  }

  return signAndStore(unsignedBase64);
}

/**
 * Ask the cron chain watcher to watch the request's destination wallet while its sponsored
 * transaction can land, so the payment wakes the hot lane about a second after it confirms
 * instead of on the lane's next 30 s slot. One lease outlives the blockhash window; a lost one
 * costs only that latency. The wake reads the chain like any slot and authorizes nothing.
 */
function leaseDestinationWatch(env: Env, request: PaymentRequestRow): void {
  // The watcher keys wallets by SDP's custody wallet id, as the balance stream does; a request
  // without one (an older row) keeps settling on the hot lane's slot.
  const custodyWalletId = request.custody_wallet_id;
  if (custodyWalletId === null) return;
  // Everything, the scope lookup included, runs inside the promise: the transaction is already
  // signed and stored, so a lease that cannot be sent must never fail the response.
  Promise.resolve()
    .then(() =>
      notifyWalletChannel(env, WALLET_WATCH_CHANNEL, {
        environment: currentClusterScope().environment,
        walletId: custodyWalletId,
        address: request.destination_address,
      })
    )
    .catch((error) =>
      getLogger().warn(
        { error, paymentRequestId: request.id },
        "pay: destination watch lease failed"
      )
    );
}

/**
 * Compile the unsigned transfer a payment request asks for, with the request's reference account
 * on the transfer instruction so the payment can be found on chain.
 *
 * @param rpc - Solana RPC, for the SPL destination account lookup.
 * @param params - The transfer and its lifetime.
 * @param params.request - The payment request: token and amount.
 * @param params.payer - The account that pays and signs client-side.
 * @param params.recipient - The request's destination address.
 * @param params.reference - The request's Solana Pay reference account.
 * @param params.feePayer - The sponsor, which also pays a missing destination token account's rent.
 * @param params.blockhash - The lifetime blockhash.
 * @param params.lastValidBlockHeight - The block height the blockhash expires after.
 * @returns The compiled, unsigned transaction as base64.
 * @throws AppError `BAD_REQUEST` when a SOL request's amount is not positive, and
 *   `AMOUNT_BELOW_RENT_MINIMUM` when the chain would refuse it for rent.
 */
async function buildPaymentTransaction(params: {
  request: PaymentRequestRow;
  terms: PaymentRequestTransferTerms;
  payer: Address;
  recipient: Address;
  reference: Address;
  feePayer: Address;
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}): Promise<string> {
  const { request, recipient, reference, feePayer, blockhash, lastValidBlockHeight } = params;
  const withReference = (instruction: Instruction & { accounts: readonly AccountMeta[] }) => ({
    ...instruction,
    accounts: [...instruction.accounts, { address: reference, role: AccountRole.READONLY }],
  });
  const payerSigner = createNoopSigner(params.payer);

  let instructions: Instruction[];
  if (request.token === SOL_MINT) {
    const lamports = (await loadPaymentMint(address(SOL_MINT))).toBaseUnits(request.amount);
    if (lamports <= 0n) {
      throw badRequest("Transfer amount must be greater than zero");
    }
    // The payer would sign a transaction the chain refuses (HOO-2375).
    await assertNoSolRentShortfall(
      {
        source: params.payer,
        payments: [{ index: 0, destination: recipient, lamports }],
      },
      "transfer"
    );
    const transferInstruction = getTransferSolInstruction({
      source: payerSigner,
      destination: recipient,
      amount: lamports,
    });
    instructions = [withReference(transferInstruction)];
  } else {
    const { createDestinationAtaInstruction, transferInstruction } =
      await buildSplTransferInstructions({
        authority: payerSigner,
        destination: recipient,
        mint: assertValidAddress(request.token, "token"),
        amount: request.amount,
        ataRentPayer: feePayer,
        transferFee: params.terms.quote,
      });
    instructions = [createDestinationAtaInstruction, withReference(transferInstruction)];
  }

  const message = buildTransactionMessage({
    feePayer,
    lifetime: { blockhash, lastValidBlockHeight },
    instructions,
    // The payer's own wallet signs; nothing says which versions it accepts.
    version: transactionVersionForSigners([params.payer]),
  });
  const txBytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
  return getBase64Decoder().decode(txBytes);
}

/** What an issued `/pay` transaction's transfer debits from the payer, as its bytes say. */
export interface IssuedTransferTerms {
  /** The transfer amount in base units: what leaves the payer's account. */
  debit: bigint;
  /** The fee the transfer states, in base units; zero when it states none. */
  fee: bigint;
  /** Whether the transfer is `TransferCheckedWithFee`, which fails on chain if `fee` is wrong. */
  withFee: boolean;
}

/**
 * Reads the transfer an issued `/pay` transaction makes: its last instruction, as
 * `buildPaymentTransaction` compiled it.
 *
 * @param transactionBase64 - The issued transaction, signed or not.
 * @returns The debit and fee its transfer instruction states.
 * @throws AppError `INTERNAL_ERROR` when its last instruction is not a transfer `/pay` builds.
 */
export function readIssuedTransferTerms(transactionBase64: string): IssuedTransferTerms {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(transactionBase64));
  const transfer = getInstructionsFromCompiledTransactionMessage(
    getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
  ).at(-1);
  const data = transfer?.data;
  if (transfer !== undefined && data !== undefined) {
    if (transfer.programAddress === SYSTEM_PROGRAM_ADDRESS) {
      const { amount } = getTransferSolInstructionDataDecoder().decode(data);
      return { debit: amount, fee: 0n, withFee: false };
    }
    if (
      transfer.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
      data[0] === TRANSFER_CHECKED_WITH_FEE_DISCRIMINATOR &&
      data[1] === TRANSFER_CHECKED_WITH_FEE_TRANSFER_FEE_DISCRIMINATOR
    ) {
      const { amount, fee } = getTransferCheckedWithFeeInstructionDataDecoder().decode(data);
      return { debit: amount, fee, withFee: true };
    }
    if (data[0] === TRANSFER_CHECKED_DISCRIMINATOR) {
      const { amount } = getTransferCheckedInstructionDataDecoder().decode(data);
      return { debit: amount, fee: 0n, withFee: false };
    }
  }
  throw internalError("Issued payment transaction does not end in a transfer /pay builds");
}

/** Whether an issued transfer is the one these terms would build now. */
function transferMatchesTerms(
  issued: IssuedTransferTerms,
  terms: PaymentRequestTransferTerms
): boolean {
  return (
    issued.debit === terms.debit &&
    issued.fee === (terms.quote?.fee ?? 0n) &&
    issued.withFee === (terms.quote?.pinned ?? false)
  );
}

/**
 * Refuses a post whose link names a total other than the one the payer would now send, so a payer
 * who scanned an older quote refreshes the page instead of signing a different amount.
 *
 * @throws AppError `CONFLICT` when `expectedDebit` is not the terms' debit.
 */
function assertDebitMatchesTerms(
  expectedDebit: string | undefined,
  terms: PaymentRequestTransferTerms
): void {
  if (expectedDebit === undefined) return;
  let shown: bigint | null;
  try {
    shown = parseTokenAmount(expectedDebit, terms.decimals);
  } catch {
    shown = null;
  }
  if (shown !== terms.debit) {
    throw conflict("The payment amount changed; refresh the payment page and scan again", {
      payerAmount: terms.payerAmount,
    });
  }
}

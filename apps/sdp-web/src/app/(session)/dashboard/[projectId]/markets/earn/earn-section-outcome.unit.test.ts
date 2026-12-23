import type { Operation, OperationOption, OperationWithdrawalRequest } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatDateTime } from "@/lib/date-format";
import { testCancellation, testEarnOperation, testPendingWithdrawal } from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import {
  type EarnOutcomeContext,
  earnDepositOutcome,
  earnWithdrawOutcome,
} from "./earn-section-outcome";
import type { EarnSectionOutcome } from "./earn-transaction-section";

// The key, then its values with their keys sorted, so each assertion pins the key and every
// value it names without depending on the order the source lists them in.
const t = (key: MessageKey, values?: TranslationValues) =>
  values === undefined ? key : `${key}${JSON.stringify(values, Object.keys(values).sort())}`;

const context: EarnOutcomeContext = {
  strategy: "Prime USDC",
  provider: "veda",
  wallet: "Treasury",
  locale: "en",
  t,
};
const noProvider: EarnOutcomeContext = { ...context, provider: undefined };
const PROVIDER = "Veda";
const FALLBACK_PROVIDER = t("DashboardEarn.core.consentProviderFallback");

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const PYUSD = requiredWellKnownMint("PYUSD", "mainnet-beta");

const NO_TERMS: Operation["terms"] = {
  expiresAt: null,
  estimate: null,
  minimum: null,
  fees: null,
  options: [],
};

type Result = NonNullable<Operation["result"]>;

function result(changes: Partial<Result> = {}): Result {
  return {
    positionId: "position-1",
    signature: "signature-1",
    source: { walletId: "wallet-1" },
    settledAmount: null,
    settlementOutcome: null,
    ...changes,
  };
}

/** The date a note states, as the outcome formats it: in UTC, whatever the viewer's zone. */
function utc(iso: string): string {
  const date = formatDateTime("en", "UTC", iso);
  if (date === null) throw new Error(`Not a date: ${iso}`);
  return date;
}

function paymentCanStart(iso: string): string {
  return t("DashboardEarn.outcome.paymentCanStart", {
    date: t("DashboardEarn.core.dateUtc", { date: utc(iso) }),
  });
}

interface OutcomeCase {
  readonly name: string;
  readonly operation: Operation;
  readonly expected: EarnSectionOutcome | undefined;
  readonly context?: EarnOutcomeContext;
}

describe("earnDepositOutcome", () => {
  // 250 USDC asked (the fixture's intent); a swap pays 251 PYUSD and encodes 249.75 USDC.
  const SWAP_TERMS: Operation["terms"] = {
    ...NO_TERMS,
    inputAmount: { mint: PYUSD, value: "251" },
    swap: {
      quotedOutput: { mint: USDC, value: "250.5" },
      depositAmount: { mint: USDC, value: "249.75" },
    },
  };
  const SETTLED = { mint: USDC, value: "249.9" };

  function deposit(changes: Partial<Operation>): Operation {
    return testEarnOperation({ status: "submitted", ...changes });
  }

  const depositing = {
    tone: "pending",
    title: t("DashboardEarn.outcome.depositing", { amount: "$250.00 USDC" }),
    note: t("DashboardEarn.outcome.depositingNote", { provider: PROVIDER }),
  } as const;
  const confirmed = (amount: string): EarnSectionOutcome => ({
    tone: "landed",
    title: t("DashboardEarn.outcome.depositConfirmed"),
    note: t("DashboardEarn.outcome.depositConfirmedNote", {
      amount,
      strategy: "Prime USDC",
      wallet: "Treasury",
    }),
  });
  const unavailable = {
    tone: "landed",
    title: t("DashboardEarn.outcome.depositConfirmed"),
    note: t("DashboardEarn.outcome.amountUnknown"),
  } as const;

  it.each<OutcomeCase>([
    {
      name: "reads nothing before submission",
      operation: deposit({ status: "prepared" }),
      expected: undefined,
    },
    {
      name: "reads nothing for a withdrawal",
      operation: testEarnOperation({
        kind: "earn.withdraw",
        intent: { kind: "earn.withdraw", positionId: "position-1", amount: { kind: "all" } },
      }),
      expected: undefined,
    },
    {
      name: "queued is depositing",
      operation: deposit({ status: "queued" }),
      expected: depositing,
    },
    {
      name: "awaiting a signature is depositing",
      operation: deposit({ status: "awaiting_signature" }),
      expected: depositing,
    },
    {
      name: "submitted is depositing",
      operation: deposit({ status: "submitted" }),
      expected: depositing,
    },
    {
      name: "settling is depositing",
      operation: deposit({ status: "settling" }),
      expected: depositing,
    },
    {
      name: "a swap in flight is swapping what was paid",
      operation: deposit({ terms: SWAP_TERMS }),
      expected: {
        tone: "pending",
        title: t("DashboardEarn.outcome.swapping", { amount: "$251.00 PYUSD" }),
        note: t("DashboardEarn.outcome.depositingNote", { provider: PROVIDER }),
      },
    },
    {
      name: "a deposit with no provider names the fallback",
      operation: deposit({}),
      context: noProvider,
      expected: {
        ...depositing,
        note: t("DashboardEarn.outcome.depositingNote", { provider: FALLBACK_PROVIDER }),
      },
    },
    {
      name: "a provider with no label reads as its id",
      operation: deposit({}),
      context: { ...context, provider: "acme" },
      expected: {
        ...depositing,
        note: t("DashboardEarn.outcome.depositingNote", { provider: "acme" }),
      },
    },
    {
      name: "landed names the amount SDP proved delivered",
      operation: deposit({
        status: "completed",
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: confirmed("$249.90 USDC"),
    },
    {
      name: "landed with a settled amount but no delivery does not claim the requested amount",
      operation: deposit({
        status: "completed",
        result: result({ settledAmount: SETTLED, settlementOutcome: null }),
      }),
      expected: unavailable,
    },
    {
      name: "landed as delivered with no settled amount does not claim the requested amount",
      operation: deposit({
        status: "completed",
        result: result({ settledAmount: null, settlementOutcome: "delivered" }),
      }),
      expected: unavailable,
    },
    {
      name: "landed with no result does not claim the requested amount",
      operation: deposit({ status: "completed", result: null }),
      expected: unavailable,
    },
    {
      name: "a landed swap with no delivery does not claim what the swap encoded",
      operation: deposit({ status: "completed", terms: SWAP_TERMS, result: result() }),
      expected: unavailable,
    },
    {
      name: "a landed swap prefers the amount SDP proved delivered",
      operation: deposit({
        status: "completed",
        terms: SWAP_TERMS,
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: {
        tone: "landed",
        title: t("DashboardEarn.outcome.depositConfirmed"),
        note: t("DashboardEarn.outcome.swapConfirmedNote", {
          amount: "$249.90 USDC",
          strategy: "Prime USDC",
        }),
      },
    },
    {
      name: "failed carries the error's message",
      operation: deposit({
        status: "failed",
        error: { code: "PROVIDER_REJECTED", message: "The vault is paused." },
      }),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.depositFailed"),
        note: "The vault is paused.",
      },
    },
    {
      name: "failed with no error has no note",
      operation: deposit({ status: "failed", error: null }),
      expected: { tone: "failed", title: t("DashboardEarn.outcome.depositFailed") },
    },
    {
      name: "an expired transaction moved nothing",
      operation: deposit({
        status: "failed",
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.depositExpired"),
        note: t("DashboardEarn.outcome.nothingMoved"),
      },
    },
    {
      name: "cancelled moved nothing",
      operation: deposit({
        status: "cancelled",
        result: result({ settlementOutcome: "cancelled" }),
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.depositCancelled"),
        note: t("DashboardEarn.outcome.nothingMoved"),
      },
    },
  ])("$name", ({ operation, expected, context: given = context }) => {
    expect(earnDepositOutcome(operation, given)).toEqual(expected);
  });
});

describe("earnWithdrawOutcome", () => {
  const DIRECT: OperationOption = {
    id: "direct",
    label: "Instant withdrawal",
    settlement: "instant",
    estimatedSeconds: null,
    mechanism: "direct",
  };
  const QUEUE: OperationOption = {
    id: "solver_queue",
    label: "Queued withdrawal",
    settlement: "delayed",
    estimatedSeconds: 86_400,
    mechanism: "solver_queue",
    discountBps: 25,
    fillWindowSeconds: 259_200,
  };
  // A provider order whose wait the provider doesn't state.
  const ORDER: OperationOption = {
    id: "provider_order",
    label: "Provider redemption",
    settlement: "delayed",
    estimatedSeconds: null,
    mechanism: "provider_order",
  };
  // No mechanism: the route reads from the id, up to the request it cancels.
  const RECOVERY: OperationOption = {
    id: "recover_expired_escrow:request-1",
    label: "Cancel withdrawal",
    settlement: "instant",
    estimatedSeconds: null,
  };
  const RELEASE: OperationOption = {
    id: "release_current_redemption",
    label: "Cancel withdrawal",
    settlement: "instant",
    estimatedSeconds: null,
    mechanism: "release_current_redemption",
  };
  // A par redemption, which states no wait.
  const OPERATOR: OperationOption = {
    id: "operator_redemption",
    label: "Redemption at par",
    settlement: "delayed",
    estimatedSeconds: null,
    mechanism: "operator_redemption",
  };
  // A route this build doesn't know reads by how it settles.
  const UNKNOWN: OperationOption = {
    id: "future_route",
    label: "A later route",
    settlement: "delayed",
    estimatedSeconds: 3_600,
  };

  type WithdrawAmount = Extract<Operation["intent"], { kind: "earn.withdraw" }>["amount"];
  const ASKED: WithdrawAmount = { kind: "token", mint: USDC, value: "25" };
  // The par intermediate is a mint the token list doesn't know: the copy names it wYLDS.
  const REDEEM: WithdrawAmount = { kind: "intermediate", mint: "wylds-mint", value: "5" };
  const ESTIMATE = { mint: USDC, value: "24.5" };
  const SETTLED = { mint: USDC, value: "24.9" };
  // The fixture's updatedAt, 2026-11-12T00:05:00Z, plus a route's wait.
  const AFTER_A_DAY = "2026-11-13T00:05:00.000Z";
  const STORED_START = "2026-12-12T23:30:00.000Z";

  function routed(option: OperationOption, estimate = NO_TERMS.estimate): Operation["terms"] {
    return { ...NO_TERMS, estimate, options: [option], selectedOptionId: option.id };
  }

  /** Terms whose transaction swaps the payout from USDC into USDT. */
  function swapped(terms: Operation["terms"]): Operation["terms"] {
    return {
      ...terms,
      payout: {
        swapInput: { mint: USDC, value: "24.49999" },
        quotedOutput: { mint: requiredWellKnownMint("USDT", "mainnet-beta"), value: "24.48" },
        minimumOutput: { mint: requiredWellKnownMint("USDT", "mainnet-beta"), value: "24.47" },
      },
    };
  }

  function withdrawal(
    terms: Operation["terms"],
    changes: Partial<Operation> = {},
    amount: WithdrawAmount = ASKED
  ): Operation {
    return testEarnOperation({
      id: "withdraw-1",
      kind: "earn.withdraw",
      status: "submitted",
      intent: { kind: "earn.withdraw", positionId: "position-1", amount },
      terms,
      ...changes,
    });
  }

  function requested(note: string): EarnSectionOutcome {
    return { tone: "landed", title: t("DashboardEarn.outcome.requested"), note };
  }

  const setAside = t("DashboardEarn.outcome.requestedPlain");
  const unavailable = {
    tone: "landed",
    title: t("DashboardEarn.outcome.withdrawalConfirmed"),
    note: t("DashboardEarn.outcome.amountUnknown"),
  } as const;
  const withdrawing = {
    tone: "pending",
    title: t("DashboardEarn.outcome.withdrawing", { amount: "$25.00 USDC" }),
    note: t("DashboardEarn.outcome.withdrawingNote", { wallet: "Treasury" }),
  } as const;
  const requesting = {
    tone: "pending",
    title: t("DashboardEarn.outcome.requesting"),
    note: t("DashboardEarn.outcome.requestingNote", { provider: PROVIDER }),
  } as const;
  const cancelling = {
    tone: "pending",
    title: t("DashboardEarn.outcome.cancelling"),
    note: t("DashboardEarn.outcome.returningSharesNote", { provider: PROVIDER }),
  } as const;
  const cancelled = (note: string): EarnSectionOutcome => ({
    tone: "landed",
    title: t("DashboardEarn.outcome.withdrawalCancelled"),
    note,
  });
  const confirmed = (amount: string): EarnSectionOutcome => ({
    tone: "landed",
    title: t("DashboardEarn.outcome.withdrawalConfirmed"),
    note: t("DashboardEarn.outcome.withdrawalConfirmedNote", { amount, wallet: "Treasury" }),
  });
  const nothingMoved = t("DashboardEarn.outcome.nothingMoved");

  it.each<OutcomeCase>([
    {
      name: "reads nothing before submission",
      operation: withdrawal(routed(DIRECT), { status: "prepared" }),
      expected: undefined,
    },
    {
      name: "reads nothing for a deposit",
      operation: testEarnOperation({ status: "submitted" }),
      expected: undefined,
    },
    // Instant.
    {
      name: "instant, queued, is withdrawing the amount asked",
      operation: withdrawal(routed(DIRECT), { status: "queued" }),
      expected: withdrawing,
    },
    {
      name: "instant, awaiting a signature, is withdrawing",
      operation: withdrawal(routed(DIRECT), { status: "awaiting_signature" }),
      expected: withdrawing,
    },
    {
      name: "instant, submitted, is withdrawing",
      operation: withdrawal(routed(DIRECT)),
      expected: withdrawing,
    },
    {
      name: "instant, settling, is still withdrawing",
      operation: withdrawal(routed(DIRECT), { status: "settling" }),
      expected: withdrawing,
    },
    {
      name: "All with no quote is withdrawing without an amount",
      operation: withdrawal(routed(DIRECT), {}, { kind: "all" }),
      expected: { ...withdrawing, title: t("DashboardEarn.movementStatus.withdrawing") },
    },
    {
      name: "All with a quote does not name estimated proceeds",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, { kind: "all" }),
      expected: { ...withdrawing, title: t("DashboardEarn.movementStatus.withdrawing") },
    },
    {
      name: "a withdrawal in shares names the shares requested",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, { kind: "shares", value: "3" }),
      expected: {
        ...withdrawing,
        title: t("DashboardEarn.outcome.withdrawing", {
          amount: `3.00 ${t("DashboardEarn.core.shareUnit")}`,
        }),
      },
    },
    {
      name: "an amount asked wins over the quote",
      operation: withdrawal(routed(DIRECT, ESTIMATE)),
      expected: withdrawing,
    },
    {
      name: "a Redeem is withdrawing the wYLDS asked",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, REDEEM),
      expected: {
        ...withdrawing,
        title: t("DashboardEarn.outcome.withdrawing", {
          amount: `5.00 ${t("DashboardEarn.parRedemption.intermediateUnit")}`,
        }),
      },
    },
    {
      name: "a Redeem, requested, says its wYLDS awaits the operator",
      operation: withdrawal(routed(OPERATOR), { status: "settling" }, REDEEM),
      expected: requested(t("DashboardEarn.parRedemption.pendingBody")),
    },
    {
      name: "an operator redemption of all holdings does not label delegated wYLDS as shares",
      operation: withdrawal(
        { ...routed(OPERATOR), inputAmount: { mint: "wylds-mint", value: "7" } },
        { status: "settling" },
        { kind: "all" }
      ),
      expected: requested(t("DashboardEarn.parRedemption.pendingBody")),
    },
    {
      name: "a settlement mismatch never confirms a payout or a share return",
      operation: withdrawal(routed(ORDER), {
        status: "settling",
        error: { code: "PROVIDER_SETTLEMENT_MISMATCH", message: "Settlement needs investigation." },
      }),
      expected: {
        tone: "pending",
        title: t("DashboardEarn.queuedWithdraw.statusChecking"),
        note: "Settlement needs investigation.",
      },
    },
    {
      // Never "Withdrawing" for money the provider may hold for days.
      name: "no route on record reads as one the provider pays later",
      operation: withdrawal(NO_TERMS),
      expected: requesting,
    },
    {
      name: "several routes and none selected reads as one the provider pays later",
      operation: withdrawal({ ...NO_TERMS, options: [QUEUE, DIRECT] }, { status: "settling" }),
      expected: requested(setAside),
    },
    {
      name: "instant, landed, names the amount SDP proved delivered",
      operation: withdrawal(routed(DIRECT), {
        status: "completed",
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: confirmed("$24.90 USDC"),
    },
    {
      name: "a payout withdrawal names what the swap delivered, not the deposit token",
      operation: withdrawal(swapped(routed(DIRECT)), {
        status: "completed",
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: requiredWellKnownMint("USDT", "mainnet-beta"),
        },
        result: result({
          settledAmount: SETTLED,
          settledPayout: { mint: requiredWellKnownMint("USDT", "mainnet-beta"), value: "24.88" },
          settlementOutcome: "delivered",
        }),
      }),
      expected: confirmed("$24.88 USDT"),
    },
    {
      name: "a payoutMint naming the deposit token is a plain withdrawal, its amount known",
      operation: withdrawal(routed(DIRECT), {
        status: "completed",
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: USDC,
        },
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: confirmed("$24.90 USDC"),
    },
    {
      name: "a payout withdrawal whose swap delivery is unknown claims no amount",
      operation: withdrawal(swapped(routed(DIRECT)), {
        status: "completed",
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: requiredWellKnownMint("USDT", "mainnet-beta"),
        },
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: unavailable,
    },
    {
      name: "instant, landed with a settled amount but no delivery, does not claim the amount asked",
      operation: withdrawal(routed(DIRECT), {
        status: "completed",
        result: result({ settledAmount: SETTLED }),
      }),
      expected: unavailable,
    },
    {
      name: "instant, landed as delivered with no settled amount, does not claim the amount asked",
      operation: withdrawal(routed(DIRECT), {
        status: "completed",
        result: result({ settlementOutcome: "delivered" }),
      }),
      expected: unavailable,
    },
    {
      name: "a Redeem with no delivery proven claims neither the USDC quoted nor the wYLDS asked",
      operation: withdrawal(
        routed(OPERATOR, ESTIMATE),
        { status: "completed", result: result({ settledAmount: SETTLED }) },
        REDEEM
      ),
      expected: unavailable,
    },
    {
      name: "a Redeem, landed with neither a delivery nor a quote, reports an unavailable amount",
      operation: withdrawal(routed(OPERATOR), { status: "completed", result: result() }, REDEEM),
      expected: unavailable,
    },
    {
      name: "a Redeem, delivered, names what SDP proved it paid",
      operation: withdrawal(
        routed(OPERATOR, ESTIMATE),
        {
          status: "completed",
          result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
        },
        REDEEM
      ),
      expected: confirmed("$24.90 USDC"),
    },
    {
      name: "landed with no amount anywhere reports an unavailable amount",
      operation: withdrawal(
        routed(DIRECT),
        { status: "completed", result: result() },
        { kind: "all" }
      ),
      expected: unavailable,
    },
    // Delayed.
    {
      name: "delayed, queued, is requesting",
      operation: withdrawal(routed(QUEUE), { status: "queued" }),
      expected: requesting,
    },
    {
      name: "delayed, awaiting a signature, is requesting",
      operation: withdrawal(routed(QUEUE), { status: "awaiting_signature" }),
      expected: requesting,
    },
    {
      name: "delayed, submitted, is requesting",
      operation: withdrawal(routed(QUEUE)),
      expected: requesting,
    },
    {
      name: "delayed with no provider names the fallback",
      operation: withdrawal(routed(QUEUE)),
      context: noProvider,
      expected: {
        ...requesting,
        note: t("DashboardEarn.outcome.requestingNote", { provider: FALLBACK_PROVIDER }),
      },
    },
    {
      name: "delayed, settling, is requested and states the payment date SDP recorded",
      operation: withdrawal(routed(QUEUE), {
        status: "settling",
        result: result({
          withdrawalRequest: {
            status: "pending",
            paymentCanStartAt: STORED_START,
            sharesRecoverableAfter: "2026-12-15T23:30:00.000Z",
          },
        }),
      }),
      expected: requested(`${setAside} ${paymentCanStart(STORED_START)}`),
    },
    {
      name: "delayed, settling, with no request on record dates payment by the route's wait",
      operation: withdrawal(routed(QUEUE), { status: "settling" }),
      expected: requested(`${setAside} ${paymentCanStart(AFTER_A_DAY)}`),
    },
    {
      name: "delayed, settling, with a request not yet dated falls back to the route's wait",
      operation: withdrawal(routed(QUEUE), {
        status: "settling",
        result: result({
          withdrawalRequest: {
            status: "creating",
            paymentCanStartAt: null,
            sharesRecoverableAfter: null,
          },
        }),
      }),
      expected: requested(`${setAside} ${paymentCanStart(AFTER_A_DAY)}`),
    },
    {
      name: "delayed requests name the shares held separately from the token requested",
      operation: withdrawal(
        { ...routed(ORDER, ESTIMATE), inputAmount: { mint: "shares", value: "24.000000001" } },
        { status: "settling" }
      ),
      expected: requested(
        t("DashboardEarn.outcome.requestedNote", {
          amount: `24.00 ${t("DashboardEarn.core.shareUnit")}`,
        })
      ),
    },
    {
      name: "delayed, settling, on a route with no stated wait states no date",
      operation: withdrawal(routed(ORDER), { status: "settling" }),
      expected: requested(setAside),
    },
    {
      name: "delayed, settling, with no amount and no date says the shares are set aside",
      operation: withdrawal(routed(ORDER), { status: "settling" }, { kind: "all" }),
      expected: requested(t("DashboardEarn.outcome.requestedPlain")),
    },
    {
      name: "a route this build doesn't know reads by how it settles",
      operation: withdrawal(routed(UNKNOWN), { status: "settling" }),
      expected: requested(`${setAside} ${paymentCanStart("2026-11-12T01:05:00.000Z")}`),
    },
    {
      name: "delayed, landed, names the amount SDP proved delivered",
      operation: withdrawal(routed(QUEUE), {
        status: "completed",
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: confirmed("$24.90 USDC"),
    },
    // Cancelled, read from the operation that cancels it.
    {
      name: "a cancellation in flight is cancelling the withdrawal",
      operation: withdrawal(routed(RECOVERY), {}, { kind: "all" }),
      expected: cancelling,
    },
    {
      name: "a redemption's cancellation, settling, reads the same",
      operation: withdrawal(routed(RELEASE), { status: "settling" }, { kind: "all" }),
      expected: cancelling,
    },
    {
      name: "a cancellation with no provider names the fallback",
      operation: withdrawal(routed(RECOVERY), {}, { kind: "all" }),
      context: noProvider,
      expected: {
        ...cancelling,
        note: t("DashboardEarn.outcome.returningSharesNote", { provider: FALLBACK_PROVIDER }),
      },
    },
    {
      name: "a cancelled request names the shares that came back, cut to two places",
      operation: withdrawal(
        routed(RECOVERY),
        {
          status: "completed",
          result: result({
            settlementOutcome: "recovered",
            settledAmount: { mint: "share-mint", value: "24.987654321" },
          }),
        },
        { kind: "all" }
      ),
      expected: cancelled(
        t("DashboardEarn.outcome.sharesReturnedAmount", {
          amount: `24.98 ${t("DashboardEarn.core.shareUnit")}`,
          wallet: "Treasury",
        })
      ),
    },
    {
      name: "a cancelled request with no amount stated says where the shares are",
      operation: withdrawal(
        routed(RECOVERY),
        { status: "completed", result: result({ settlementOutcome: "recovered" }) },
        { kind: "all" }
      ),
      expected: cancelled(t("DashboardEarn.outcome.sharesReturned")),
    },
    {
      name: "a cancelled redemption claims neither shares nor a payout",
      operation: withdrawal(
        routed(RELEASE),
        { status: "completed", result: result({ settlementOutcome: "recovered" }) },
        { kind: "all" }
      ),
      expected: cancelled(t("DashboardEarn.outcome.releasedNote")),
    },
    {
      name: "a cancellation that failed left the withdrawal pending, and says why",
      operation: withdrawal(
        routed(RELEASE),
        {
          status: "failed",
          error: { code: "TRANSACTION_FAILED", message: "The request had closed." },
        },
        { kind: "all" }
      ),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.withdrawalNotCancelled"),
        note: "The request had closed.",
      },
    },
    {
      name: "a cancellation that expired unsent moved nothing",
      operation: withdrawal(
        routed(RELEASE),
        {
          status: "failed",
          error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
        },
        { kind: "all" }
      ),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalNotCancelled"),
        note: nothingMoved,
      },
    },
    // Cancelled, read from the withdrawal itself.
    {
      name: "a withdrawal whose request was cancelled reads as its cancellation does",
      operation: withdrawal(routed(QUEUE), {
        status: "cancelled",
        result: result({
          settlementOutcome: "cancelled",
          settledAmount: { mint: "share-mint", value: "24.987654321" },
        }),
      }),
      expected: cancelled(
        t("DashboardEarn.outcome.sharesReturnedAmount", {
          amount: `24.98 ${t("DashboardEarn.core.shareUnit")}`,
          wallet: "Treasury",
        })
      ),
    },
    {
      name: "a redemption that was cancelled reads as its cancellation does",
      operation: withdrawal(routed(OPERATOR), {
        status: "cancelled",
        result: result({ settlementOutcome: "cancelled" }),
      }),
      expected: cancelled(t("DashboardEarn.outcome.releasedNote")),
    },
    // Ended otherwise.
    {
      name: "cancelled moved nothing",
      operation: withdrawal(routed(DIRECT), { status: "cancelled" }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalCancelled"),
        note: nothingMoved,
      },
    },
    {
      name: "a payout swap that failed on chain keeps its reason and points to the deposit token",
      operation: withdrawal(swapped(routed(DIRECT, ESTIMATE)), {
        status: "failed",
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: requiredWellKnownMint("USDT", "mainnet-beta"),
        },
        error: { code: "TRANSACTION_FAILED", message: "custom program error: 0x1900" },
      }),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.withdrawalFailed"),
        note: `custom program error: 0x1900 ${t("DashboardEarn.outcome.payoutSwapFailedRetry", { token: "USDC" })}`,
      },
    },
    {
      name: "a payout withdrawal refused before it landed keeps its own reason",
      operation: withdrawal(swapped(routed(DIRECT, ESTIMATE)), {
        status: "failed",
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: requiredWellKnownMint("USDT", "mainnet-beta"),
        },
        error: { code: "SIGNING_REJECTED", message: "The sponsor refused to sign." },
      }),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.withdrawalFailed"),
        note: "The sponsor refused to sign.",
      },
    },
    {
      name: "failed carries the error's message",
      operation: withdrawal(routed(QUEUE), {
        status: "failed",
        error: { code: "PROVIDER_REJECTED", message: "The queue is closed." },
      }),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.withdrawalFailed"),
        note: "The queue is closed.",
      },
    },
    {
      name: "an expired transaction moved nothing",
      operation: withdrawal(routed(DIRECT), {
        status: "failed",
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalExpired"),
        note: nothingMoved,
      },
    },
  ])("$name", ({ operation, expected, context: given = context }) => {
    expect(earnWithdrawOutcome(operation, given)).toEqual(expected);
  });

  it.each<[OperationWithdrawalRequest["status"], string]>([
    ["fulfillable", `${setAside} ${paymentCanStart(STORED_START)}`],
    ["closed_or_unknown", t("DashboardEarn.queuedWithdraw.closedOrUnknownBody")],
    ["expired_cancelable", t("DashboardEarn.queuedWithdraw.recoveryReady")],
    ["cancelling", t("DashboardEarn.queuedWithdraw.statusChecking")],
    ["fulfilled", t("DashboardEarn.queuedWithdraw.statusChecking")],
    ["cancelled", t("DashboardEarn.queuedWithdraw.statusChecking")],
    ["failed", t("DashboardEarn.queuedWithdraw.statusChecking")],
  ])("shows the %s request note while the operation is settling", (status, note) => {
    const operation = withdrawal(routed(QUEUE), {
      status: "settling",
      result: result({
        withdrawalRequest: {
          status,
          paymentCanStartAt: STORED_START,
          sharesRecoverableAfter: null,
        },
      }),
    });
    expect(earnWithdrawOutcome(operation, context)).toEqual(
      status === "expired_cancelable"
        ? { ...requested(note), title: t("DashboardEarn.movementStatus.withdrawalExpired") }
        : requested(note)
    );
  });

  it("reads a pending withdrawal as cancelling from the moment its cancellation is accepted", () => {
    const pending = testPendingWithdrawal();
    const marked = { ...pending, canCancel: false, cancelRequestedAt: pending.updatedAt };
    expect(earnWithdrawOutcome(pending, context)?.title).toBe(t("DashboardEarn.outcome.requested"));
    expect(earnWithdrawOutcome(marked, context)).toEqual(cancelling);
    expect(earnWithdrawOutcome(testCancellation(pending), context)).toEqual(cancelling);
  });

  it("states a recorded payment date in UTC", () => {
    const outcome = earnWithdrawOutcome(
      withdrawal(routed(QUEUE), {
        status: "settling",
        result: result({
          withdrawalRequest: {
            status: "pending",
            paymentCanStartAt: STORED_START,
            sharesRecoverableAfter: null,
          },
        }),
      }),
      context
    );
    expect(outcome?.note).toContain("Dec 12, 2026");
  });
});

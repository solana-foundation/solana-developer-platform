import type { Operation, OperationOption, OperationWithdrawalRequest } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatDateTime } from "@/lib/date-format";
import {
  testCancellation,
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnMovementWord } from "./earn-movement-status";
import {
  type EarnOutcomeContext,
  earnStatusNote,
  earnSubmissionOutcome,
} from "./earn-section-outcome";
import type { EarnSectionOutcome } from "./earn-transaction-section";

// The key, then its values with their keys sorted, so each assertion pins the key and every
// value it names without depending on the order the source lists them in.
const t = (key: MessageKey, values?: TranslationValues) =>
  values === undefined ? key : `${key}${JSON.stringify(values, Object.keys(values).sort())}`;

const context: EarnOutcomeContext = { strategy: "Prime USDC", locale: "en", t };

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const PYUSD = requiredWellKnownMint("PYUSD", "mainnet-beta");
const USDT = requiredWellKnownMint("USDT", "mainnet-beta");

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

/** The word its Activity row shows, which titles the toast too. */
const word = (name: EarnMovementWord) => t(`DashboardEarn.movementStatus.${name}`);

function payableAfter(iso: string): string {
  // In UTC, whatever the viewer's zone.
  const date = formatDateTime("en", "UTC", iso);
  if (date === null) throw new Error(`Not a date: ${iso}`);
  return t("DashboardEarn.outcome.paymentCanStart", {
    date: t("DashboardEarn.core.dateUtc", { date }),
  });
}

const amountUnknown = t("DashboardEarn.outcome.amountUnknown");
const noFundsMoved = t("DashboardEarn.outcome.noFundsMoved");
/** What SDP stores for a transaction that landed and failed: the program's own error. */
const failedOnChain = {
  code: "TRANSACTION_FAILED",
  message: "instruction at index 1 was rejected: the program rejected it with error code 1",
};

interface OutcomeCase {
  readonly name: string;
  readonly operation: Operation;
  readonly expected: EarnSectionOutcome | undefined;
}

describe("a deposit's outcome", () => {
  // A swap pays 251 PYUSD and sets 249.75 USDC aside for the strategy.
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

  const into = (amount: string) =>
    t("DashboardEarn.outcome.depositNote", { amount, strategy: "Prime USDC" });
  const depositing: EarnSectionOutcome = {
    tone: "pending",
    title: word("depositing"),
    note: into("$250.00 USDC"),
  };
  const deposited = (note: string): EarnSectionOutcome => ({
    tone: "landed",
    title: word("deposited"),
    note,
  });

  it.each<OutcomeCase>([
    {
      name: "says nothing before submission",
      operation: deposit({ status: "prepared" }),
      expected: undefined,
    },
    { name: "queued", operation: deposit({ status: "queued" }), expected: depositing },
    {
      name: "awaiting a signature",
      operation: deposit({ status: "awaiting_signature" }),
      expected: depositing,
    },
    { name: "submitted", operation: deposit({ status: "submitted" }), expected: depositing },
    {
      name: "settling",
      operation: deposit({ status: "settling" }),
      expected: { ...depositing, title: word("depositPending") },
    },
    {
      name: "a swap in flight names what was paid",
      operation: deposit({ terms: SWAP_TERMS }),
      expected: { ...depositing, note: into("$251.00 PYUSD") },
    },
    {
      name: "being cancelled before it was sent",
      operation: deposit({ status: "queued", cancelRequestedAt: "2026-11-12T00:01:00Z" }),
      expected: { tone: "pending", title: t("DashboardEarn.outcome.cancellingDeposit") },
    },
    {
      name: "landed names the amount SDP proved delivered",
      operation: deposit({
        status: "completed",
        terms: SWAP_TERMS,
        result: result({ settledAmount: SETTLED, settlementOutcome: "delivered" }),
      }),
      expected: deposited(into("$249.90 USDC")),
    },
    {
      name: "landed with a settled amount but no delivery claims no amount",
      operation: deposit({ status: "completed", result: result({ settledAmount: SETTLED }) }),
      expected: deposited(amountUnknown),
    },
    {
      name: "landed as delivered with no settled amount claims no amount",
      operation: deposit({
        status: "completed",
        result: result({ settlementOutcome: "delivered" }),
      }),
      expected: deposited(amountUnknown),
    },
    {
      name: "landed with no result claims no amount",
      operation: deposit({ status: "completed", terms: SWAP_TERMS, result: null }),
      expected: deposited(amountUnknown),
    },
    {
      name: "failed carries the error's message",
      operation: deposit({
        status: "failed",
        error: { code: "PROVIDER_REJECTED", message: "The vault is paused." },
      }),
      expected: { tone: "failed", title: word("depositFailed"), note: "The vault is paused." },
    },
    {
      name: "failed on chain never shows the program's error",
      operation: deposit({ status: "failed", error: failedOnChain }),
      expected: {
        tone: "failed",
        title: word("depositFailed"),
        note: t("DashboardEarn.outcome.rejectedOnChain"),
      },
    },
    {
      name: "failed with no error has no note",
      operation: deposit({ status: "failed", error: null }),
      expected: { tone: "failed", title: word("depositFailed") },
    },
    {
      name: "expired moved nothing",
      operation: deposit({
        status: "failed",
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.depositExpired"),
        note: noFundsMoved,
      },
    },
    {
      name: "cancelled moved nothing",
      operation: deposit({ status: "cancelled" }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.depositCancelled"),
        note: noFundsMoved,
      },
    },
    {
      name: "cancelled because SDP refused it keeps the reason",
      operation: deposit({
        status: "cancelled",
        error: { code: "DEPOSIT_REFUSED", message: "Vault deposits are paused for this strategy" },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.depositCancelled"),
        note: "Vault deposits are paused for this strategy",
      },
    },
  ])("$name", ({ operation, expected }) => {
    expect(earnSubmissionOutcome(operation, context)).toEqual(expected);
  });
});

describe("a withdrawal's outcome", () => {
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
  const DELIVERED = result({ settledAmount: SETTLED, settlementOutcome: "delivered" });
  const STORED_START = "2026-12-12T23:30:00.000Z";

  function routed(option: OperationOption, estimate = NO_TERMS.estimate): Operation["terms"] {
    return { ...NO_TERMS, estimate, options: [option], selectedOptionId: option.id };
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

  /** A withdrawal whose transaction swaps its USDC payout into USDT. */
  function swapped(changes: Partial<Operation>): Operation {
    return withdrawal(
      {
        ...routed(DIRECT, ESTIMATE),
        payout: {
          swapInput: { mint: USDC, value: "24.49999" },
          quotedOutput: { mint: USDT, value: "24.48" },
          minimumOutput: { mint: USDT, value: "24.47" },
        },
      },
      {
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: ASKED,
          payoutMint: USDT,
        },
        ...changes,
      }
    );
  }

  const from = (amount: string) =>
    t("DashboardEarn.outcome.withdrawalNote", { amount, strategy: "Prime USDC" });
  const withdrawing: EarnSectionOutcome = {
    tone: "pending",
    title: word("withdrawing"),
    note: from("$25.00 USDC"),
  };
  /** Its provider has it, so its toast is done. */
  const pending = (note: string): EarnSectionOutcome => ({
    tone: "recorded",
    title: word("withdrawalPending"),
    note,
  });
  const withdrawn = (note: string): EarnSectionOutcome => ({
    tone: "landed",
    title: word("withdrawn"),
    note,
  });
  const cancelling: EarnSectionOutcome = {
    tone: "pending",
    title: t("DashboardEarn.outcome.cancelling"),
  };
  const cancelled = (note: string): EarnSectionOutcome => ({
    tone: "landed",
    title: t("DashboardEarn.outcome.withdrawalCancelled"),
    note,
  });

  it.each<OutcomeCase>([
    {
      name: "says nothing before submission",
      operation: withdrawal(routed(DIRECT), { status: "prepared" }),
      expected: undefined,
    },
    // Until its provider holds it, every route withdraws alike.
    ...[DIRECT, QUEUE, ORDER].flatMap((option) =>
      (["queued", "awaiting_signature", "submitted"] as const).map((status) => ({
        name: `${option.id}, ${status}`,
        operation: withdrawal(routed(option), { status }),
        expected: withdrawing,
      }))
    ),
    {
      name: "instant, settling, is still withdrawing",
      operation: withdrawal(routed(DIRECT), { status: "settling" }),
      expected: withdrawing,
    },
    {
      name: "All names no estimated proceeds",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, { kind: "all" }),
      expected: { ...withdrawing, note: from(t("DashboardEarn.core.allHoldings")) },
    },
    {
      name: "a withdrawal in shares names the shares asked",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, { kind: "shares", value: "3" }),
      expected: { ...withdrawing, note: from(`3.00 ${t("DashboardEarn.core.shareUnit")}`) },
    },
    {
      name: "a Redeem names the wYLDS asked",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {}, REDEEM),
      expected: {
        ...withdrawing,
        note: from(`5.00 ${t("DashboardEarn.parRedemption.intermediateUnit")}`),
      },
    },
    {
      name: "landed names the amount SDP proved delivered",
      operation: withdrawal(routed(QUEUE), { status: "completed", result: DELIVERED }),
      expected: withdrawn(from("$24.90 USDC")),
    },
    {
      name: "a payout withdrawal names what the swap delivered, not the deposit token",
      operation: swapped({
        status: "completed",
        result: { ...DELIVERED, settledPayout: { mint: USDT, value: "24.88" } },
      }),
      expected: withdrawn(from("$24.88 USDT")),
    },
    {
      name: "a payout withdrawal whose swap delivery is unknown claims no amount",
      operation: swapped({ status: "completed", result: DELIVERED }),
      expected: withdrawn(amountUnknown),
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
        result: DELIVERED,
      }),
      expected: withdrawn(from("$24.90 USDC")),
    },
    {
      name: "landed with a settled amount but no delivery claims no amount",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {
        status: "completed",
        result: result({ settledAmount: SETTLED }),
      }),
      expected: withdrawn(amountUnknown),
    },
    {
      name: "landed as delivered with no settled amount claims no amount",
      operation: withdrawal(routed(DIRECT, ESTIMATE), {
        status: "completed",
        result: result({ settlementOutcome: "delivered" }),
      }),
      expected: withdrawn(amountUnknown),
    },
    // With its provider.
    {
      name: "a route with no stated wait names what was asked",
      operation: withdrawal(routed(ORDER), { status: "settling" }),
      expected: pending(from("$25.00 USDC")),
    },
    {
      // Never "Withdrawing" for money the provider may hold for days.
      name: "no route on record reads as one the provider pays later",
      operation: withdrawal(NO_TERMS, { status: "settling" }),
      expected: pending(from("$25.00 USDC")),
    },
    {
      name: "a request not yet dated dates payment by the route's wait",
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
      // The fixture's updatedAt, 2026-11-12T00:05:00Z, plus a day.
      expected: pending(payableAfter("2026-11-13T00:05:00.000Z")),
    },
    {
      name: "a route this build doesn't know dates payment by its wait",
      operation: withdrawal(routed(UNKNOWN), { status: "settling" }),
      expected: pending(payableAfter("2026-11-12T01:05:00.000Z")),
    },
    {
      name: "an error on it keeps its toast open and promises no date",
      operation: withdrawal(routed(QUEUE), {
        status: "settling",
        error: { code: "PROVIDER_SETTLEMENT_MISMATCH", message: "Settlement needs investigation." },
      }),
      expected: { ...pending(from("$25.00 USDC")), tone: "pending" },
    },
    // Cancelled before it was sent.
    {
      name: "being cancelled before it was sent",
      operation: withdrawal(routed(DIRECT), {
        status: "awaiting_signature",
        cancelRequestedAt: "2026-11-12T00:01:00Z",
      }),
      expected: cancelling,
    },
    {
      name: "cancelled moved nothing",
      operation: withdrawal(routed(DIRECT), { status: "cancelled" }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalCancelled"),
        note: noFundsMoved,
      },
    },
    // Ended otherwise.
    {
      name: "a payout swap that failed on chain points to the deposit token",
      operation: swapped({ status: "failed", error: failedOnChain }),
      expected: {
        tone: "failed",
        title: word("withdrawalFailed"),
        note: t("DashboardEarn.outcome.payoutRejectedOnChain", { token: "USDC" }),
      },
    },
    {
      name: "a payout withdrawal refused before it landed keeps its own reason",
      operation: swapped({
        status: "failed",
        error: { code: "SIGNING_REJECTED", message: "The sponsor refused to sign." },
      }),
      expected: {
        tone: "failed",
        title: word("withdrawalFailed"),
        note: "The sponsor refused to sign.",
      },
    },
    {
      name: "expired moved nothing",
      operation: withdrawal(routed(DIRECT), {
        status: "failed",
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalExpired"),
        note: noFundsMoved,
      },
    },
  ])("$name", ({ operation, expected }) => {
    expect(earnSubmissionOutcome(operation, context)).toEqual(expected);
  });

  it.each<[OperationWithdrawalRequest["status"], EarnSectionOutcome]>([
    ["pending", pending(payableAfter(STORED_START))],
    ["fulfillable", pending(payableAfter(STORED_START))],
    [
      "expired_cancelable",
      {
        tone: "ended",
        title: word("withdrawalExpired"),
        note: t("DashboardEarn.queuedWithdraw.recoveryReady"),
      },
    ],
    ["cancelling", cancelling],
    // However it closed, only a finished withdrawal says how it ended.
    ...(["closed_or_unknown", "fulfilled", "cancelled", "failed"] as const).map(
      (status): [OperationWithdrawalRequest["status"], EarnSectionOutcome] => [
        status,
        { tone: "recorded", title: word("checkingOutcome"), note: from("$25.00 USDC") },
      ]
    ),
  ])("reads a request recorded as %s", (status, expected) => {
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
    expect(earnSubmissionOutcome(operation, context)).toEqual(expected);
  });

  const RETURNED = { mint: "share-mint", value: "24.987654321" };
  const sharesReturned = t("DashboardEarn.outcome.sharesReturned");
  const wYldsKept = t("DashboardEarn.outcome.releasedNote");

  it.each<OutcomeCase>([
    {
      name: "in flight",
      operation: testCancellation(testUnpaidWithdrawal()),
      expected: cancelling,
    },
    {
      name: "settling",
      operation: testCancellation(testPendingWithdrawal(), { status: "settling" }),
      expected: cancelling,
    },
    {
      name: "a request's gives its shares back",
      operation: testCancellation(testUnpaidWithdrawal(), {
        status: "completed",
        result: result({ settlementOutcome: "recovered", settledAmount: RETURNED }),
      }),
      expected: cancelled(sharesReturned),
    },
    {
      name: "a redemption's claims neither shares nor a payout",
      operation: testCancellation(testPendingWithdrawal(), {
        status: "completed",
        result: result({ settlementOutcome: "recovered" }),
      }),
      expected: cancelled(wYldsKept),
    },
    {
      name: "one that failed left the withdrawal pending, and says why",
      operation: testCancellation(testPendingWithdrawal(), {
        status: "failed",
        error: { code: "TRANSACTION_FAILED", message: "The request had closed." },
      }),
      expected: {
        tone: "failed",
        title: t("DashboardEarn.outcome.withdrawalNotCancelled"),
        note: "The request had closed.",
      },
    },
    {
      name: "one that expired unsent moved nothing",
      operation: testCancellation(testPendingWithdrawal(), {
        status: "failed",
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired." },
      }),
      expected: {
        tone: "ended",
        title: t("DashboardEarn.outcome.withdrawalNotCancelled"),
        note: noFundsMoved,
      },
    },
  ])("the operation cancelling it: $name", ({ operation, expected }) => {
    expect(earnSubmissionOutcome(operation, context)).toEqual(expected);
  });

  it("reads the withdrawal itself as its cancellation does, from acceptance to the end", () => {
    const request = testPendingWithdrawal();
    const marked = { ...request, canCancel: false, cancelRequestedAt: request.updatedAt };
    expect(earnSubmissionOutcome(request, context)?.title).toBe(word("withdrawalPending"));
    expect(earnSubmissionOutcome(marked, context)).toEqual(cancelling);
    const ended = {
      status: "cancelled",
      result: result({ settlementOutcome: "cancelled", settledAmount: RETURNED }),
    } as const;
    expect(earnSubmissionOutcome(testUnpaidWithdrawal(ended), context)).toEqual(
      cancelled(sharesReturned)
    );
    expect(earnSubmissionOutcome(testPendingWithdrawal(ended), context)).toEqual(
      cancelled(wYldsKept)
    );
  });
});

describe("earnStatusNote", () => {
  const note = (operation: Operation) => earnStatusNote(operation, "en", t);

  it.each<[string, Operation]>([
    ["a deposit under way", testEarnOperation({ status: "submitted" })],
    [
      "a delivery whose amount is on record",
      testEarnOperation({
        result: result({
          settledAmount: { mint: USDC, value: "250" },
          settlementOutcome: "delivered",
        }),
      }),
    ],
    ["a wait its provider doesn't date", testPendingWithdrawal()],
    [
      "shares SDP counted back",
      testUnpaidWithdrawal({
        status: "cancelled",
        result: result({
          settlementOutcome: "cancelled",
          settledAmount: { mint: "share-mint", value: "95" },
        }),
      }),
    ],
    // The shares it returns read as a row of its terms.
    ["a cancellation that quotes its shares", testCancellation(testUnpaidWithdrawal())],
  ])("adds nothing to %s", (_, operation) => {
    expect(note(operation)).toBeUndefined();
  });

  it("says what a cancellation gives back where no amount does", () => {
    expect(note(testCancellation(testPendingWithdrawal()))).toBe(
      t("DashboardEarn.core.cancelNotes.operator_redemption")
    );
    expect(
      note(testCancellation(testUnpaidWithdrawal(), { status: "completed", result: result() }))
    ).toBe(t("DashboardEarn.outcome.sharesReturned"));
  });
});

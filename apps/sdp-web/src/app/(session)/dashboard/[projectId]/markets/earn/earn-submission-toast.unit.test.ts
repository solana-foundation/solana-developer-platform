import { type Operation, PRE_SUBMISSION_OPERATION_STATUSES } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatDateTimeWithZone } from "@/lib/date-format";
import { testEarnOperation, testPendingWithdrawal } from "@/test/earn-operations";
import type { ApprovalFormat } from "./earn-custody-approval";
import {
  type EarnSubmissionWatch,
  earnSubmissionToast,
  isEarnSubmissionMoving,
} from "./earn-submission-toast";
import type { EarnSectionOutcome } from "./earn-transaction-section";

// The key, then its values with their keys sorted, as `earn-section-outcome.unit.test.ts` pins.
const t = (key: MessageKey, values?: TranslationValues) =>
  values === undefined ? key : `${key}${JSON.stringify(values, Object.keys(values).sort())}`;

const FORMAT: ApprovalFormat = { t, locale: "en-US", timeZone: "America/New_York" };

const CONFIRMING = { type: "wait", reason: "Confirming" } as const;

const NOW = Date.parse("2026-12-15T17:00:00.000Z");

const LIVE: EarnSubmissionWatch = { status: "live", approvalWindow: "open" };
const COLD: EarnSubmissionWatch = { status: "cold", approvalWindow: "open" };
const READ_FAILED: EarnSubmissionWatch = { status: "unavailable", approvalWindow: "open" };

function submitted(changes: Partial<Operation> = {}): Operation {
  return testEarnOperation({ status: "submitted", nextAction: CONFIRMING, ...changes });
}

const depositing: EarnSectionOutcome = {
  tone: "pending",
  title: "Depositing",
  note: "$250.00 USDC into Prime USDC",
};

const OWNER_SIGNATURE = {
  type: "sign_transaction",
  transaction: "AQAB",
  lastValidBlockHeight: "1",
  expiresAt: null,
} as const;

const FIREBLOCKS = {
  type: "sign_in_provider",
  provider: "Fireblocks",
  providerTransactionId: "provider-transaction",
  instructions: "Approve the deposit in the Fireblocks console.",
  handoffUrl: "https://custody.example/transactions/provider-transaction",
} as const;

describe("isEarnSubmissionMoving", () => {
  it.each<{ name: string; operation: Operation; moving: boolean }>([
    { name: "queued", operation: submitted({ status: "queued" }), moving: true },
    {
      name: "awaiting SDP's custody signature",
      operation: submitted({ status: "awaiting_signature" }),
      moving: true,
    },
    { name: "confirming", operation: submitted(), moving: true },
    {
      name: "waiting on an approval in the custody provider",
      operation: submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS }),
      moving: false,
    },
    {
      name: "waiting on the owner's wallet signature",
      operation: submitted({
        status: "awaiting_signature",
        nextAction: OWNER_SIGNATURE,
      }),
      moving: false,
    },
    {
      name: "settling with the provider",
      operation: submitted({ status: "settling" }),
      moving: false,
    },
    { name: "completed", operation: submitted({ status: "completed" }), moving: false },
    {
      name: "reporting an error while it still runs",
      operation: submitted({ error: { code: "SERVICE_UNAVAILABLE", message: "Not confirmed." } }),
      moving: false,
    },
  ])("reads $name as moving: $moving", ({ operation, moving }) => {
    expect(isEarnSubmissionMoving(operation)).toBe(moving);
  });
});

describe("earnSubmissionToast", () => {
  it("loads while SDP moves the work and its watch is live", () => {
    expect(earnSubmissionToast(submitted(), depositing, LIVE, FORMAT)).toEqual({
      stage: "moving",
      title: "Depositing",
      note: "$250.00 USDC into Prime USDC",
      action: undefined,
    });
  });

  it("stops loading once the watch goes cold, and stays until it is updated or closed", () => {
    expect(earnSubmissionToast(submitted(), depositing, COLD, FORMAT)).toMatchObject({
      stage: "waiting",
      title: "Depositing",
    });
  });

  it("stops loading once its reads stop, and says the status could not be refreshed", () => {
    expect(earnSubmissionToast(submitted(), depositing, READ_FAILED, FORMAT)).toEqual({
      stage: "attention",
      title: "Depositing",
      note: t("DashboardEarn.core.refreshFailed"),
      action: undefined,
    });
    // A person's next step still reads as it did: the custody provider's own instructions.
    const waiting = submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS });
    expect(earnSubmissionToast(waiting, depositing, READ_FAILED, FORMAT).note).toBe(
      FIREBLOCKS.instructions
    );
    // Nor does work still waiting on dispatch load again.
    const dispatching = submitted({
      status: "queued",
      nextAction: { type: "wait", reason: "Waiting for custody provider execution" },
    });
    expect(earnSubmissionToast(dispatching, depositing, READ_FAILED, FORMAT)).toMatchObject({
      stage: "attention",
      note: t("DashboardEarn.core.refreshFailed"),
    });
  });

  it("stays still while the provider settles the work, which can take days", () => {
    const settling = submitted({ status: "settling" });
    expect(earnSubmissionToast(settling, depositing, LIVE, FORMAT).stage).toBe("waiting");
  });

  it("states the custody provider's own instructions and links its https handoff", () => {
    const waiting = submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS });
    expect(earnSubmissionToast(waiting, depositing, LIVE, FORMAT)).toEqual({
      stage: "waiting",
      title: "Depositing",
      note: "Approve the deposit in the Fireblocks console.",
      action: {
        label: t("DashboardEarn.core.openProvider", { provider: "Fireblocks" }),
        href: "https://custody.example/transactions/provider-transaction",
      },
    });
  });

  it.each([
    "http://custody.example/transactions/provider-transaction",
    "https://user:pass@custody.example/transactions/provider-transaction",
    "https://user@custody.example/transactions/provider-transaction",
    "javascript:alert(1)",
    "malformed",
    null,
  ])("links no provider handoff at %s", (handoffUrl) => {
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: { ...FIREBLOCKS, handoffUrl },
    });
    expect(earnSubmissionToast(waiting, depositing, LIVE, FORMAT).action).toBeUndefined();
  });

  it("dates the custody approval in the viewer's zone while its window is open", () => {
    const expiresAt = "2026-12-15T17:01:00.000Z";
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: { ...FIREBLOCKS, expiresAt },
    });
    const deadline = formatDateTimeWithZone(FORMAT.locale, FORMAT.timeZone, expiresAt);
    if (deadline === null) throw new Error("The deadline should format");
    expect(earnSubmissionToast(waiting, depositing, LIVE, FORMAT)).toMatchObject({
      stage: "waiting",
      note: FIREBLOCKS.instructions,
      detail: t("DashboardCustody.approveBy", { deadline }),
      action: { href: FIREBLOCKS.handoffUrl },
    });
  });

  it("stops asking once the approval window closes, by the clock when reads have stopped", () => {
    const lapsed = submitted({
      status: "awaiting_signature",
      nextAction: { ...FIREBLOCKS, expiresAt: new Date(NOW).toISOString() },
    });
    for (const watch of [LIVE, READ_FAILED]) {
      expect(
        earnSubmissionToast(lapsed, depositing, { ...watch, approvalWindow: "closed" }, FORMAT)
      ).toEqual({
        stage: "attention",
        title: "Depositing",
        note: t("DashboardCustody.approvalWindowClosed"),
        detail: undefined,
        action: undefined,
      });
    }
  });

  it("offers nothing time-limited before the browser's clock reads", () => {
    const unread: EarnSubmissionWatch = { ...LIVE, approvalWindow: "checking" };
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: { ...FIREBLOCKS, expiresAt: "2026-12-15T17:01:00.000Z" },
    });
    expect(earnSubmissionToast(waiting, depositing, unread, FORMAT)).toEqual({
      stage: "waiting",
      title: "Depositing",
      note: undefined,
      detail: undefined,
      action: undefined,
    });
    // An approval without a deadline has nothing to wait for.
    const open = submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS });
    expect(earnSubmissionToast(open, depositing, LIVE, FORMAT).note).toBe(FIREBLOCKS.instructions);
  });

  it.each(PRE_SUBMISSION_OPERATION_STATUSES)(
    "says what moves, not what dispatch waits on, while %s",
    (status) => {
      const dispatching = submitted({
        status,
        nextAction: { type: "wait", reason: "Waiting for custody provider execution" },
      });
      expect(earnSubmissionToast(dispatching, depositing, LIVE, FORMAT)).toMatchObject({
        stage: "moving",
        note: depositing.note,
        detail: undefined,
      });
    }
  );

  // A disputed custody receipt holds the work settling, with support's instructions.
  it.each(["awaiting_signature", "submitted", "settling"] as const)(
    "warns with the error over the wait it leaves, never loading, while %s",
    (status) => {
      const reason = "Contact support and keep tracking this operation.";
      const message = "The provider has not confirmed dispatch.";
      const unconfirmed = submitted({
        status,
        error: { code: "SERVICE_UNAVAILABLE", message },
        nextAction: { type: "wait", reason },
      });
      // The error and its instructions outlast a failed refresh: they are what the user acts on.
      for (const watch of [LIVE, READ_FAILED]) {
        expect(earnSubmissionToast(unconfirmed, depositing, watch, FORMAT)).toEqual({
          stage: "attention",
          title: "Depositing",
          note: message,
          detail: reason,
          action: undefined,
        });
      }
    }
  );

  it("asks for the owner's wallet signature", () => {
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: OWNER_SIGNATURE,
    });
    expect(earnSubmissionToast(waiting, depositing, LIVE, FORMAT)).toMatchObject({
      stage: "waiting",
      note: t("DashboardEarn.core.walletSignature"),
      action: undefined,
    });
  });

  it("ends with View transaction on the strategy's cluster once the work lands", () => {
    const landed = submitted({
      status: "completed",
      nextAction: null,
      result: {
        positionId: "position-1",
        signature: "5ignature",
        source: { walletId: "wallet-1" },
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    const deposited: EarnSectionOutcome = { ...depositing, tone: "landed", title: "Deposited" };
    const shown = earnSubmissionToast(landed, deposited, COLD, FORMAT);
    expect(shown).toMatchObject({
      kind: "success",
      title: "Deposited",
      note: "$250.00 USDC into Prime USDC",
      stage: "final",
    });
    expect(shown.action?.label).toBe(t("DashboardEarn.core.viewTransaction"));
    // A sandbox project's work is on devnet.
    expect(shown.action?.href).toMatch(/\/tx\/5ignature\?cluster=devnet$/);
  });

  it("links nothing for landed work that carries no signature", () => {
    const landed = submitted({ status: "completed", nextAction: null, result: null });
    const deposited: EarnSectionOutcome = { tone: "landed", title: "Deposited" };
    expect(earnSubmissionToast(landed, deposited, LIVE, FORMAT).action).toBeUndefined();
  });

  it.each([
    ["recorded", "info", t("DashboardEarn.core.viewTransaction")],
    ["ended", "warning", undefined],
  ] as const)(
    "is done with a withdrawal its provider has %s, as the toaster times it out",
    (tone, kind, label) => {
      const shown = earnSubmissionToast(
        testPendingWithdrawal(),
        { tone, title: "Withdrawal pending" },
        LIVE,
        FORMAT
      );
      expect(shown).toMatchObject({ stage: "final", kind, title: "Withdrawal pending" });
      expect(shown.action?.label).toBe(label);
    }
  );

  it("ends a failure with the API's reason and work that never moved with a warning", () => {
    const failed: EarnSectionOutcome = {
      tone: "failed",
      title: "Deposit failed",
      note: "The vault refused the deposit.",
    };
    expect(earnSubmissionToast(submitted({ status: "failed" }), failed, LIVE, FORMAT)).toEqual({
      kind: "error",
      title: "Deposit failed",
      note: "The vault refused the deposit.",
      action: undefined,
      stage: "final",
    });
    const cancelled: EarnSectionOutcome = {
      tone: "ended",
      title: "Deposit cancelled",
      note: "No funds moved.",
    };
    expect(
      earnSubmissionToast(submitted({ status: "cancelled" }), cancelled, LIVE, FORMAT)
    ).toMatchObject({ kind: "warning", stage: "final" });
  });
});

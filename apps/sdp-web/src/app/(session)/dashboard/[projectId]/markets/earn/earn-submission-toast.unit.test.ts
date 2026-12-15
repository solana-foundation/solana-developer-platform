import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { testEarnOperation } from "@/test/earn-operations";
import {
  type EarnSubmissionWatch,
  earnSubmissionToast,
  isEarnSubmissionMoving,
} from "./earn-submission-toast";
import type { EarnSectionOutcome } from "./earn-transaction-section";

// The key, then its values with their keys sorted, as `earn-section-outcome.unit.test.ts` pins.
const t = (key: MessageKey, values?: TranslationValues) =>
  values === undefined ? key : `${key}${JSON.stringify(values, Object.keys(values).sort())}`;

const CONFIRMING = { type: "wait", reason: "Confirming" } as const;

const LIVE: EarnSubmissionWatch = { live: true, readFailed: false };
const COLD: EarnSubmissionWatch = { live: false, readFailed: false };
const READ_FAILED: EarnSubmissionWatch = { live: true, readFailed: true };

function submitted(changes: Partial<Operation> = {}): Operation {
  return testEarnOperation({ status: "submitted", nextAction: CONFIRMING, ...changes });
}

const depositing: EarnSectionOutcome = {
  tone: "pending",
  title: "Depositing 250 USDC",
  note: "Veda counts it once it reads it onchain. You can leave this page.",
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
  ])("reads $name as moving: $moving", ({ operation, moving }) => {
    expect(isEarnSubmissionMoving(operation)).toBe(moving);
  });
});

describe("earnSubmissionToast", () => {
  it("loads while SDP moves the work and its watch is live", () => {
    expect(earnSubmissionToast(submitted(), depositing, LIVE, t)).toEqual({
      kind: "loading",
      title: "Depositing 250 USDC",
      note: "Veda counts it once it reads it onchain. You can leave this page.",
      action: undefined,
      final: false,
    });
  });

  it("stops loading once the watch goes cold, and stays until it is updated or closed", () => {
    expect(earnSubmissionToast(submitted(), depositing, COLD, t)).toMatchObject({
      kind: "info",
      title: "Depositing 250 USDC",
      final: false,
    });
  });

  it("stops loading once its reads stop, and says the status could not be refreshed", () => {
    expect(earnSubmissionToast(submitted(), depositing, READ_FAILED, t)).toEqual({
      kind: "warning",
      title: "Depositing 250 USDC",
      note: t("DashboardEarn.core.refreshFailed"),
      action: undefined,
      final: false,
    });
    // A person's next step still reads as it did: the custody provider's own instructions.
    const waiting = submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS });
    expect(earnSubmissionToast(waiting, depositing, READ_FAILED, t).note).toBe(
      FIREBLOCKS.instructions
    );
  });

  it("stays still while the provider settles the work, which can take days", () => {
    const settling = submitted({ status: "settling" });
    expect(earnSubmissionToast(settling, depositing, LIVE, t).kind).toBe("info");
  });

  it("states the custody provider's own instructions and links its https handoff", () => {
    const waiting = submitted({ status: "awaiting_signature", nextAction: FIREBLOCKS });
    expect(earnSubmissionToast(waiting, depositing, LIVE, t)).toEqual({
      kind: "info",
      title: "Depositing 250 USDC",
      note: "Approve the deposit in the Fireblocks console.",
      action: {
        label: t("DashboardEarn.core.openProvider", { provider: "Fireblocks" }),
        href: "https://custody.example/transactions/provider-transaction",
      },
      final: false,
    });
  });

  it.each([
    "http://custody.example/transactions/provider-transaction",
    "javascript:alert(1)",
    null,
  ])("links no provider handoff at %s", (handoffUrl) => {
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: { ...FIREBLOCKS, handoffUrl },
    });
    expect(earnSubmissionToast(waiting, depositing, LIVE, t).action).toBeUndefined();
  });

  it("asks for the owner's wallet signature", () => {
    const waiting = submitted({
      status: "awaiting_signature",
      nextAction: OWNER_SIGNATURE,
    });
    expect(earnSubmissionToast(waiting, depositing, LIVE, t)).toMatchObject({
      kind: "info",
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
    const confirmed: EarnSectionOutcome = {
      tone: "landed",
      title: "Deposit confirmed",
      note: "250 USDC is in Prime USDC, from Treasury.",
    };
    const shown = earnSubmissionToast(landed, confirmed, COLD, t);
    expect(shown).toMatchObject({
      kind: "success",
      title: "Deposit confirmed",
      note: "250 USDC is in Prime USDC, from Treasury.",
      final: true,
    });
    expect(shown.action?.label).toBe(t("DashboardEarn.core.viewTransaction"));
    // A sandbox project's work is on devnet.
    expect(shown.action?.href).toMatch(/\/tx\/5ignature\?cluster=devnet$/);
  });

  it("links nothing for landed work that carries no signature", () => {
    const landed = submitted({ status: "completed", nextAction: null, result: null });
    const confirmed: EarnSectionOutcome = { tone: "landed", title: "Deposit confirmed" };
    expect(earnSubmissionToast(landed, confirmed, LIVE, t).action).toBeUndefined();
  });

  it("ends a failure with the API's reason and work that never moved with a warning", () => {
    const failed: EarnSectionOutcome = {
      tone: "failed",
      title: "Deposit failed",
      note: "The vault refused the deposit.",
    };
    expect(earnSubmissionToast(submitted({ status: "failed" }), failed, LIVE, t)).toEqual({
      kind: "error",
      title: "Deposit failed",
      note: "The vault refused the deposit.",
      action: undefined,
      final: true,
    });
    const cancelled: EarnSectionOutcome = {
      tone: "ended",
      title: "Deposit cancelled",
      note: "Nothing moved.",
    };
    expect(
      earnSubmissionToast(submitted({ status: "cancelled" }), cancelled, LIVE, t)
    ).toMatchObject({ kind: "warning", final: true });
  });
});

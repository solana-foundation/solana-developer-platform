// @vitest-environment jsdom

import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen } from "@testing-library/react";
import type { Mock } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EarnSectionActions, type EarnSectionOperation } from "./earn-transaction-section";

vi.mock("@/i18n/provider", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key.split(".").at(-1),
}));

/** A withdrawal of All prepared on its instant route, on review with Submit to press. */
function withdrawal(changes: Partial<Operation> = {}): Operation {
  return {
    id: "operation",
    kind: "earn.withdraw",
    status: "prepared",
    environment: "sandbox",
    intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-10T12:00:00.000Z",
    updatedAt: "2026-12-10T12:00:00.000Z",
    ...changes,
  };
}

/**
 * The section's operation for the actions row, built directly: the request paths behind it run
 * through the review and preparation hooks, whose behavior the section-level tests
 * (`earn-withdraw-section.unit.test.tsx`) exercise as a whole. What is pinned here is the row's
 * own rule: every control waits while a request is in flight, wherever in the section it runs.
 */
function section(
  options: {
    /** A preparation or re-preparation is in flight in the section's own hooks. */
    pending?: boolean;
    /** The review is answering a press on the operation. */
    reviewBusy?: boolean;
    renewalStage?: "current" | "renewing" | "stale";
  } = {}
): { section: EarnSectionOperation; act: Mock } {
  const { pending = false, reviewBusy = false, renewalStage = "current" } = options;
  const operation = withdrawal();
  const act = vi.fn(async () => undefined);
  const assembled = {
    prepared: operation,
    busy: false,
    failure: undefined,
    run: async () => undefined,
    update: () => undefined,
    drop: () => undefined,
    review: {
      operation,
      readError: false,
      busy: reviewBusy,
      pressing: false,
      error: undefined,
      expired: false,
      renewalStage,
      act,
      chooseRoute: vi.fn(async () => undefined),
    },
    operation,
    step: "review" as const,
    submitted: false,
    // The hook derives this as `preparation.busy || review.busy`:
    pending: pending || reviewBusy,
    inputsLocked: pending || reviewBusy,
    inputsHeld: true,
    edited: () => undefined,
  };
  return { section: assembled as unknown as EarnSectionOperation, act };
}

function renderActions(sectionResult: EarnSectionOperation) {
  return render(
    <EarnSectionActions
      section={sectionResult}
      submitLabel="Confirm withdrawal"
      onClose={() => undefined}
    />
  );
}

const submit = () => screen.getByRole("button", { name: /^Confirm withdrawal/ });
const refresh = () => screen.getByRole("button", { name: "refreshTerms" });

afterEach(() => {
  cleanup();
});

describe("Earn section actions", () => {
  it("holds Submit while a preparation runs, even with terms current", () => {
    const { section: held } = section({ pending: true });
    renderActions(held);
    // Without the hold, `reviewButtonState("current", …)` would leave Submit ready here.
    expect(submit().hasAttribute("disabled")).toBe(true);
    // The terms are current, so no renewal is offered while it runs:
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    expect(screen.getByRole("button", { name: "cancel" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows Submit pressed while the review answers its press", () => {
    const { section: answering } = section({ reviewBusy: true });
    renderActions(answering);
    expect(submit().getAttribute("aria-busy")).toBe("true");
  });

  it("holds Refresh terms while a request runs on stale terms, and offers it once idle", () => {
    const { section: held } = section({ pending: true, renewalStage: "stale" });
    const view = renderActions(held);
    expect(refresh().hasAttribute("disabled")).toBe(true);

    view.unmount();
    const { section: idle } = section({ renewalStage: "stale" });
    renderActions(idle);
    expect(refresh().hasAttribute("disabled")).toBe(false);
  });
});

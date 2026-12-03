// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferDirection } from "@/hooks/use-dashboard-controller";
import type { TransferFlow } from "@/hooks/use-transfer-flow";
import * as coreApi from "@/lib/core-api";
import type { EarnOperation } from "@/lib/core-operation";
import type { DashboardData, YieldStrategy } from "@/types";
import { TransferDialog } from "./transfer-dialog";

const strategy: YieldStrategy = {
  id: "strategy_1",
  provider: "kamino",
  providerReference: "vault_1",
  name: "Kamino Vault USDC",
  sourceKind: "defi",
  depositMints: ["usdc"],
  shareMint: "shares",
  currentApy: "0.05",
  liquidityTerm: "instant",
  status: "active",
  hostCluster: "devnet",
  fundable: true,
  capabilities: { deposit: true },
  depositSlippage: null,
  withdrawalSlippage: null,
};

const unsigned = {
  type: "sign_transaction",
  transaction: "unsigned",
  lastValidBlockHeight: "100",
  expiresAt: null,
} as const;

function operation(overrides: Partial<EarnOperation> = {}): EarnOperation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    intent: {
      kind: "earn.deposit",
      strategyId: strategy.id,
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "1.5" },
    },
    actionId: "action",
    version: 1,
    nextAction: unsigned,
    terms: {
      inputAmount: { mint: "usdc", value: "1.5" },
      expiresAt: null,
      estimate: { mint: "shares", value: "1.43181" },
      minimum: { mint: "shares", value: "1.42" },
      fees: [],
      options: [],
    },
    resourceRef: null,
    result: null,
    canCancel: true,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

function dashboard(operations: EarnOperation[]): DashboardData {
  return {
    wallet: { address: "owner", cluster: "devnet" },
    token: { mint: "usdc", symbol: "USDC" },
    checking: { balance: "18.31" },
    savings: {
      strategy,
      position: {
        id: "position",
        ownerAddress: "owner",
        provider: "kamino",
        providerReference: "vault_1",
        label: "Kamino Vault USDC",
        tokenMint: "usdc",
        shareMint: "shares",
        createdAt: null,
        closedAt: null,
        tokenValue: "10",
      },
      balance: "10",
      earned: "0",
    },
    total: "28.31",
    operations,
    connection: { apiLabel: "Local SDP", checkedAt: "2026-12-02T12:00:00Z" },
  };
}

interface Mocks {
  prepare: (
    direction: TransferDirection,
    amount: string
  ) => Promise<EarnOperation>;
  chooseRoute: (
    operation: EarnOperation,
    optionId: string
  ) => Promise<EarnOperation>;
  discard: (operation: EarnOperation) => Promise<void>;
  confirm: (operation: EarnOperation) => Promise<EarnOperation>;
}

/** Stands in for the dashboard controller: every read lands in `operations`. */
function Harness({
  flow,
  operations,
  mocks,
  later = [],
}: {
  flow: TransferFlow;
  operations: EarnOperation[];
  mocks: Mocks;
  /** Reads that land after render, such as recovery submitting the transfer. */
  later?: EarnOperation[];
}) {
  const [list, setList] = useState(operations);
  const [open, setOpen] = useState(true);
  const [confirming, setConfirming] = useState<ReadonlySet<string>>(new Set());
  const land = (read: EarnOperation) => {
    setList((current) => [
      read,
      ...current.filter((item) => item.id !== read.id),
    ]);
    return read;
  };
  return (
    <TransferDialog
      flow={flow}
      open={open}
      onOpenChange={setOpen}
      onOperation={vi.fn()}
      data={dashboard([
        ...later,
        ...list.filter((item) => !later.some((read) => read.id === item.id)),
      ])}
      actions={{
        confirming,
        prepare: async (...args) => land(await mocks.prepare(...args)),
        chooseRoute: async (...args) => land(await mocks.chooseRoute(...args)),
        discard: mocks.discard,
        confirm: async (prepared) => {
          setConfirming(new Set([prepared.id]));
          try {
            return land(await mocks.confirm(prepared));
          } finally {
            setConfirming(new Set());
          }
        },
      }}
    />
  );
}

function renderDialog({
  flow = { session: 1, direction: "to-savings" },
  operations = [],
  ...overrides
}: Partial<Mocks> & {
  flow?: TransferFlow;
  operations?: EarnOperation[];
}) {
  const mocks = {
    prepare: vi.fn<Mocks["prepare"]>(
      overrides.prepare ?? (async () => operation())
    ),
    chooseRoute: vi.fn<Mocks["chooseRoute"]>(
      overrides.chooseRoute ?? (async (prepared) => prepared)
    ),
    discard: vi.fn<Mocks["discard"]>(overrides.discard ?? (async () => {})),
    confirm: vi.fn<Mocks["confirm"]>(
      overrides.confirm ??
        (async (prepared) => ({ ...prepared, status: "queued" as const }))
    ),
  };
  const view = render(
    <Harness flow={flow} operations={operations} mocks={mocks} />
  );
  const land = (later: EarnOperation[]) =>
    view.rerender(
      <Harness
        flow={flow}
        operations={operations}
        mocks={mocks}
        later={later}
      />
    );
  return { mocks, land, dialog: within(screen.getByRole("dialog")) };
}

async function review(dialog: ReturnType<typeof within>, amount = "1.5") {
  fireEvent.change(dialog.getByLabelText("Amount"), {
    target: { value: amount },
  });
  await act(async () =>
    fireEvent.click(dialog.getByRole("button", { name: "Review" }))
  );
}

beforeEach(() => {
  vi.spyOn(toast, "error").mockReturnValue("");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TransferDialog", () => {
  it("shows live terms in the same dialog and signs only on confirmation", async () => {
    const { mocks, dialog } = renderDialog({});
    await review(dialog);

    expect(mocks.prepare).toHaveBeenCalledWith("to-savings", "1.5");
    expect(dialog.getByText("Review transfer")).toBeDefined();
    expect(dialog.getByText("≈ 1.4318 shares")).toBeDefined();
    expect(dialog.getByText("None")).toBeDefined();
    expect(mocks.confirm).not.toHaveBeenCalled();

    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(dialog.getByText("Moving $1.50 to savings")).toBeDefined();
    expect(dialog.getByText("Sending")).toBeDefined();
  });

  it.each(["1.43185", "0.00001"])(
    "shows the enforced minimum of %s shares exactly",
    async (value) => {
      const { dialog } = renderDialog({
        prepare: async () =>
          operation({
            terms: {
              ...operation().terms,
              minimum: { mint: "shares", value },
            },
          }),
      });
      await review(dialog);
      expect(dialog.getByText(`${value} shares`)).toBeDefined();
    }
  );

  it("refuses an amount over the available balance before asking SDP", () => {
    const { mocks, dialog } = renderDialog({});
    fireEvent.change(dialog.getByLabelText("Amount"), {
      target: { value: "18.32" },
    });
    expect(dialog.getByRole("button", { name: "Review" })).toHaveProperty(
      "disabled",
      true
    );
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("discards a cancellable preparation when the customer goes back", async () => {
    const { mocks, dialog } = renderDialog({});
    await review(dialog);
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Back" }))
    );
    expect(mocks.discard).toHaveBeenCalledWith(operation());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(dialog.getByLabelText("Amount")).toBeDefined();
  });

  it("keeps the amount and offers a retry when preparation fails", async () => {
    const { mocks, dialog } = renderDialog({
      prepare: vi
        .fn<Mocks["prepare"]>()
        .mockRejectedValueOnce(new Error("Preparation unavailable"))
        .mockResolvedValueOnce(operation()),
    });
    await review(dialog);
    expect(dialog.getByRole("alert").textContent).toBe(
      "Preparation unavailable"
    );
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Try again" }))
    );
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.prepare.mock.calls[1]).toEqual(["to-savings", "1.5"]);
  });

  it("never confirms expired terms and replaces them with a new preparation", async () => {
    const expired = operation({
      terms: { ...operation().terms, expiresAt: "2000-01-01T00:00:00.000Z" },
    });
    const fresh = operation({ id: "fresh" });
    const { mocks, dialog } = renderDialog({
      prepare: vi
        .fn<Mocks["prepare"]>()
        .mockResolvedValueOnce(expired)
        .mockResolvedValueOnce(fresh),
    });
    await review(dialog);
    expect(dialog.queryByRole("button", { name: "Confirm" })).toBeNull();
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Get new terms" }))
    );
    expect(mocks.discard).toHaveBeenCalledWith(expired);
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("prepares a chosen withdrawal route and still requires final review", async () => {
    const choice = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: "usdc", value: "1.5" },
      },
      nextAction: { type: "select_option" },
      terms: {
        expiresAt: null,
        estimate: null,
        minimum: null,
        fees: null,
        options: [
          { id: "instant", label: "Instant withdrawal", settlement: "instant" },
          { id: "queued", label: "Queued withdrawal", settlement: "delayed" },
        ],
      },
    });
    const prepared = operation({
      ...choice,
      actionId: "prepared",
      version: 2,
      nextAction: unsigned,
      terms: {
        ...choice.terms,
        description: "Queued withdrawal",
        estimate: { mint: "usdc", value: "1.49" },
        options: [],
      },
    });
    const { mocks, dialog } = renderDialog({
      flow: { session: 1, direction: "to-checking" },
      prepare: async () => choice,
      chooseRoute: vi
        .fn<Mocks["chooseRoute"]>()
        .mockRejectedValueOnce(new Error("Route unavailable"))
        .mockResolvedValueOnce(prepared),
    });
    await review(dialog);
    expect(dialog.queryByRole("button", { name: "Confirm" })).toHaveProperty(
      "disabled",
      true
    );
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: /Queued withdrawal/ }))
    );
    expect(dialog.getByRole("alert").textContent).toBe("Route unavailable");
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: /Queued withdrawal/ }))
    );
    expect(mocks.chooseRoute.mock.calls).toEqual([
      [choice, "queued"],
      [choice, "queued"],
    ]);
    expect(dialog.getByText("≈ $1.49")).toBeDefined();
    expect(mocks.confirm).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    expect(mocks.confirm).toHaveBeenCalledWith(prepared);
  });

  it("says a queued withdrawal pays out later, with its discount and fill window", async () => {
    const queued = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: "usdc", value: "1.5" },
      },
      terms: {
        description: "Queued withdrawal",
        expiresAt: null,
        estimate: { mint: "usdc", value: "1.49" },
        minimum: null,
        fees: null,
        options: [
          {
            id: "solver_queue",
            label: "Queued withdrawal",
            settlement: "delayed",
            discountBps: 25,
            fillWindowSeconds: 259_200,
          },
        ],
        selectedOptionId: "solver_queue",
      },
    });
    const { dialog } = renderDialog({
      flow: { session: 1, direction: "to-checking" },
      prepare: async () => queued,
    });
    await review(dialog);
    expect(
      dialog.getByText(
        "This route pays out later. The balance moves once the payout settles. A solver takes a 0.25% discount and has 3 days to fill it."
      )
    ).toBeDefined();
  });

  it("after a failed submit offers only confirming again, never discarding or new terms", async () => {
    const { mocks, dialog } = renderDialog({
      confirm: vi
        .fn<Mocks["confirm"]>()
        .mockRejectedValueOnce(new Error("Network unavailable"))
        .mockResolvedValueOnce(operation({ status: "queued" })),
    });
    await review(dialog);
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    expect(dialog.getByRole("alert").textContent).toBe("Network unavailable");
    for (const name of ["Back", "Edit", "Get new terms", "Try again"])
      expect(dialog.queryByRole("button", { name })).toBeNull();
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm again" }))
    );
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.confirm.mock.calls[1]).toEqual(mocks.confirm.mock.calls[0]);
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it.each([
    [true, 1],
    [false, 0],
  ] as const)(
    "says a failed submit retries only when it is saved (%s)",
    async (saved, notes) => {
      vi.spyOn(coreApi, "hasSavedSubmission").mockReturnValue(saved);
      const { dialog } = renderDialog({
        confirm: vi
          .fn<Mocks["confirm"]>()
          .mockRejectedValue(new Error("Network unavailable")),
      });
      await review(dialog);
      await act(async () =>
        fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
      );
      expect(dialog.queryAllByText(/retry automatically/)).toHaveLength(notes);
    }
  );

  it("drops the retry note and stale error once recovery submits the transfer", async () => {
    vi.spyOn(coreApi, "hasSavedSubmission").mockReturnValue(true);
    const { dialog, land } = renderDialog({
      confirm: vi
        .fn<Mocks["confirm"]>()
        .mockRejectedValue(new Error("Network unavailable")),
    });
    await review(dialog);
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    expect(dialog.queryAllByText(/retry automatically/)).toHaveLength(1);

    act(() => land([operation({ status: "queued" })]));
    expect(dialog.queryAllByText(/retry automatically/)).toHaveLength(0);
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByText("Sending")).toBeDefined();
  });

  it("closing after a failed submit keeps the transfer", async () => {
    const { mocks, dialog } = renderDialog({
      confirm: vi
        .fn<Mocks["confirm"]>()
        .mockRejectedValue(new Error("Network unavailable")),
    });
    await review(dialog);
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    await act(async () =>
      fireEvent.click(dialog.getAllByRole("button", { name: "Close" })[0])
    );
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("tells the customer when a submission fails after they closed the dialog", async () => {
    let reject: (error: Error) => void = () => {};
    const { dialog } = renderDialog({
      confirm: () =>
        new Promise<EarnOperation>((_resolve, fail) => {
          reject = fail;
        }),
    });
    await review(dialog);
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Confirm" }))
    );
    await act(async () =>
      fireEvent.click(dialog.getAllByRole("button", { name: "Close" })[0])
    );
    await act(async () => reject(new Error("Network unavailable")));
    expect(toast.error).toHaveBeenCalledWith("Transfer not submitted", {
      description: "Network unavailable",
    });
  });

  it.each([
    "queued",
    "awaiting_signature",
    "submitted",
    "settling",
    "failed",
  ] as const)(
    "offers nothing to sign, refresh or cancel once a transfer is %s",
    (status) => {
      const { mocks, dialog } = renderDialog({
        flow: { session: 1, direction: "to-savings", operationId: "operation" },
        operations: [operation({ status, nextAction: { type: "refresh" } })],
      });
      for (const name of ["Confirm", "Get new terms", "Back", "Cancel"])
        expect(dialog.queryByRole("button", { name })).toBeNull();
      // The corner close button and the footer one.
      expect(dialog.getAllByRole("button", { name: "Close" })).toHaveLength(2);
      expect(mocks.discard).not.toHaveBeenCalled();
    }
  );

  it("shows progress, never Confirm, for a review SDP reports as submitted", async () => {
    const { mocks, dialog } = renderDialog({
      prepare: async () => operation({ status: "queued" }),
    });
    await review(dialog);
    expect(dialog.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(dialog.getByText("Moving $1.50 to savings")).toBeDefined();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("treats a provider signature as observation only", () => {
    const { dialog } = renderDialog({
      flow: { session: 1, direction: "to-savings", operationId: "operation" },
      operations: [
        operation({
          status: "awaiting_signature",
          nextAction: {
            type: "sign_in_provider",
            provider: "fireblocks",
            providerTransactionId: "proposal",
            instructions: "Sign in Fireblocks",
            handoffUrl: null,
          },
        }),
      ],
    });
    expect(dialog.getByText("Waiting for signature")).toBeDefined();
    expect(dialog.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("reports recovered shares without presenting them as dollars", () => {
    const { dialog } = renderDialog({
      flow: { session: 1, direction: "to-checking", operationId: "operation" },
      operations: [
        operation({
          kind: "earn.withdraw",
          intent: {
            kind: "earn.withdraw",
            positionId: "position",
            amount: { kind: "all" },
          },
          status: "completed",
          nextAction: null,
          result: {
            positionId: "position",
            signature: "recovery",
            settledAmount: { mint: "share-token", value: "3" },
            settlementOutcome: "recovered",
          },
        }),
      ],
    });
    expect(dialog.getByText("Recovered")).toBeDefined();
    const detail = dialog.getByText(/^3 \(/);
    expect(detail.textContent).not.toContain("$");
    expect(detail.textContent).not.toContain("USDC");
  });
});

import {
  EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  type EarnVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import {
  isSdpProgressOperationStatus,
  MOVEMENT_OPERATION_STATUSES,
  OPERATION_STATUSES,
  type Operation,
  SDP_PROGRESS_OPERATION_STATUSES,
} from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import {
  testCancellation,
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import {
  type EarnMovement,
  earnCustodyStrategiesInFlight,
  earnInFlightMovementByPosition,
  earnMovementHolding,
  earnMovementStatus,
  earnMovementStrategy,
  earnTopUpPosition,
  earnWithdrawalPositionIds,
  isCancellingExit,
  isEarnMovement,
  isEarnMovementInFlight,
  isPendingExit,
  isWithdrawalPosition,
  movementAmountSign,
  movementTokenAmount,
  type ProviderRequestState,
  providerRequestState,
  requestPastWaiting,
} from "./earn-movement-status";
import { earnStrategyReferenceKey } from "./earn-strategy";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");

const withdrawal = (overrides: Partial<Operation> = {}) =>
  testEarnOperation({
    id: "withdrawal-1",
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "position-kamino", amount: { kind: "all" } },
    ...overrides,
  });

type Outcome = NonNullable<Operation["result"]>["settlementOutcome"];

type MovementStatus = EarnMovement["status"];

function movement(
  kind: Operation["kind"],
  status: MovementStatus,
  settlementOutcome: Outcome = null,
  error: Operation["error"] = null
): EarnMovement {
  return {
    ...testEarnOperation(),
    kind,
    status,
    error,
    result:
      settlementOutcome === null
        ? null
        : {
            positionId: "position",
            signature: null,
            source: { walletId: "wallet" },
            settledAmount: null,
            settlementOutcome,
          },
  };
}

describe("earnMovementStatus", () => {
  it.each<[Operation["kind"], MovementStatus, Outcome, ReturnType<typeof earnMovementStatus>]>([
    ["earn.deposit", "queued", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "awaiting_signature", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "submitted", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "settling", null, { word: "depositPending", tone: "progress" }],
    ["earn.deposit", "completed", "delivered", { word: "deposited", tone: "positive" }],
    ["earn.deposit", "failed", null, { word: "depositFailed", tone: "critical" }],
    ["earn.deposit", "cancelled", null, { word: "cancelled", tone: "neutral" }],
    ["earn.withdraw", "submitted", null, { word: "withdrawing", tone: "progress" }],
    ["earn.withdraw", "settling", null, { word: "withdrawalPending", tone: "progress" }],
    ["earn.withdraw", "completed", "delivered", { word: "withdrawn", tone: "positive" }],
    ["earn.withdraw", "completed", null, { word: "withdrawn", tone: "positive" }],
    ["earn.withdraw", "failed", null, { word: "withdrawalFailed", tone: "critical" }],
    ["earn.withdraw", "cancelled", "cancelled", { word: "cancelled", tone: "neutral" }],
    ["earn.withdraw", "cancelled", null, { word: "cancelled", tone: "neutral" }],
  ])("reads a %s that is %s (%s) as its word", (kind, status, outcome, expected) => {
    expect(earnMovementStatus(movement(kind, status, outcome))).toEqual(expected);
  });

  it("reads a transaction that expired before it ran as Expired, in either direction", () => {
    const expired = { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" };
    for (const kind of ["earn.deposit", "earn.withdraw"] as const) {
      expect(earnMovementStatus(movement(kind, "failed", null, expired))).toEqual({
        word: "expired",
        tone: "neutral",
      });
    }
    // Any other failure keeps its direction's word.
    const refused = { code: "SIGNING_REJECTED", message: "The sponsor refused it" };
    expect(earnMovementStatus(movement("earn.deposit", "failed", null, refused)).word).toBe(
      "depositFailed"
    );
  });
});

describe("a withdrawal its provider holds", () => {
  /** An instant withdrawal, whose shares are paid for in its own transaction. */
  const instant = () => {
    const withdrawal = testPendingWithdrawal();
    const [option] = withdrawal.terms.options;
    if (!option) throw new Error("Expected the fixture's option");
    return testPendingWithdrawal({
      terms: { ...withdrawal.terms, options: [{ ...option, settlement: "instant" }] },
    });
  };
  const word = (operation: Operation) => {
    if (!isEarnMovement(operation)) throw new Error(`${operation.id} is no movement`);
    return earnMovementStatus(operation).word;
  };

  it("is pending whichever provider holds it, and never for one that pays as it lands", () => {
    for (const route of ["operator_redemption", "provider_order", "solver_queue"] as const) {
      const withdrawal = testPendingWithdrawal({}, route);
      expect(isPendingExit(withdrawal)).toBe(true);
      expect(word(withdrawal)).toBe("withdrawalPending");
      // Still SDP's to send, so nothing is pending with the provider yet.
      expect(word({ ...withdrawal, status: "submitted" })).toBe("withdrawing");
    }
    expect(isPendingExit(instant())).toBe(false);
    expect(word(instant())).toBe("withdrawing");
    expect(word(testUnpaidWithdrawal())).toBe("withdrawalExpired");
  });

  it("reads Cancelling once SDP records its cancellation, until it ends", () => {
    const requested = { cancelRequestedAt: "2026-11-13T00:00:00Z", canCancel: false };
    expect(isCancellingExit(testPendingWithdrawal(requested))).toBe(true);
    expect(word(testPendingWithdrawal(requested))).toBe("cancelling");
    // An earlier attempt that failed leaves it there to cancel again.
    expect(word(testPendingWithdrawal({ ...requested, canCancel: true }))).toBe(
      "withdrawalPending"
    );
    expect(word(testPendingWithdrawal({ ...requested, status: "cancelled" }))).toBe("cancelled");
    // A provider order keeps the request from before it was sent, which cancelled nothing.
    expect(word(testPendingWithdrawal(requested, "provider_order"))).toBe("withdrawalPending");
  });

  /** A queued withdrawal still settling, its request last observed in this status. */
  const requestedAs = (status: EarnVaultWithdrawalRequestStatus): Operation => {
    const { result, ...withdrawal } = testPendingWithdrawal({}, "solver_queue");
    if (!result) throw new Error("Expected the fixture's result");
    const request = { status, paymentCanStartAt: null, sharesRecoverableAfter: null };
    return { ...withdrawal, result: { ...result, withdrawalRequest: request } };
  };
  const STATES = {
    creating: "waiting",
    pending: "waiting",
    fulfillable: "waiting",
    expired_cancelable: "ready",
    cancelling: "returning",
    closed_or_unknown: "checking",
    fulfilled: "checking",
    cancelled: "checking",
    failed: "checking",
  } as const satisfies Record<EarnVaultWithdrawalRequestStatus, ProviderRequestState>;

  it.each(EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES)(
    "says where a %s request stands while its withdrawal settles",
    (status) => {
      const settling = requestedAs(status);
      expect(providerRequestState(settling)).toBe(STATES[status]);
      expect(providerRequestState({ ...settling, status: "completed" })).toBeUndefined();
      // Its cancellation outranks the status the request was last observed in.
      const cancelling = { ...settling, cancelRequestedAt: "2026-11-13T00:00:00Z" };
      expect(providerRequestState(cancelling)).toBe("returning");
    }
  );

  it("waits on one with no request to read, and on none that no provider holds", () => {
    for (const route of ["operator_redemption", "provider_order", "solver_queue"] as const) {
      expect(providerRequestState(testPendingWithdrawal({}, route))).toBe("waiting");
    }
    expect(providerRequestState(instant())).toBeUndefined();
    expect(providerRequestState(testEarnOperation({ status: "settling" }))).toBeUndefined();
  });

  it("is past waiting once it can no longer be paid, or may have been", () => {
    expect(requestPastWaiting(requestedAs("pending"))).toBeUndefined();
    expect(requestPastWaiting(requestedAs("fulfillable"))).toBeUndefined();
    expect(requestPastWaiting(instant())).toBeUndefined();
    expect(requestPastWaiting(requestedAs("expired_cancelable"))).toBe("ready");
    expect(requestPastWaiting(requestedAs("cancelling"))).toBe("returning");
    expect(requestPastWaiting(requestedAs("closed_or_unknown"))).toBe("checking");
  });
});

describe("the positions a withdrawal names", () => {
  const discovered = testPendingWithdrawal({
    intent: { kind: "earn.withdraw", positionId: "discovered", amount: { kind: "all" } },
  });

  it("are the one asked for and the one SDP recorded, and none for a deposit", () => {
    expect(earnWithdrawalPositionIds(discovered)).toEqual(["discovered", "position-1"]);
    expect(earnWithdrawalPositionIds({ ...discovered, result: null })).toEqual(["discovered"]);
    expect(earnWithdrawalPositionIds(testEarnOperation())).toEqual([]);
  });

  it("each match it", () => {
    expect(isWithdrawalPosition(discovered, "discovered")).toBe(true);
    expect(isWithdrawalPosition(discovered, "position-1")).toBe(true);
    expect(isWithdrawalPosition(discovered, "other")).toBe(false);
  });
});

describe("earnMovementHolding", () => {
  const strategies = [{ id: "strategy-kamino", name: "Kamino Vault USDC" }];
  const positions = [
    { id: "position-kamino", label: "Kamino position", providerReference: "vault-kamino" },
    { id: "position-unnamed", label: "", providerReference: "vault-unnamed" },
  ];
  const deposit: Pick<Operation, "intent" | "result"> = {
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy-kamino",
      source: { walletId: "wallet" },
      amount: { mint: "mint", value: "250" },
    },
    result: null,
  };
  const withdrawal = (
    positionId: string,
    strategyId?: string
  ): Pick<Operation, "intent" | "result"> => ({
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    result:
      strategyId === undefined
        ? null
        : {
            positionId,
            strategyId,
            signature: null,
            source: { walletId: "wallet" },
            settledAmount: null,
            settlementOutcome: null,
          },
  });

  it("names a deposit by its strategy and a withdrawal by its position", () => {
    expect(earnMovementHolding(deposit, strategies, positions)).toEqual({
      name: "Kamino Vault USDC",
      strategy: strategies[0],
      position: undefined,
    });
    expect(earnMovementHolding(withdrawal("position-kamino"), strategies, positions)).toEqual({
      name: "Kamino position",
      strategy: undefined,
      position: positions[0],
    });
    // A position the provider left unnamed goes by its reference, as every surface names it.
    expect(earnMovementHolding(withdrawal("position-unnamed"), strategies, positions).name).toBe(
      "vault-unnamed"
    );
  });

  it("names a withdrawal whose position is gone by the strategy SDP recorded", () => {
    const gone = withdrawal("position-gone", "strategy-kamino");
    expect(earnMovementHolding(gone, strategies, positions).name).toBe("Kamino Vault USDC");
    expect(earnMovementHolding(gone, undefined, undefined).name).toBeUndefined();
  });
});

describe("earnMovementStrategy", () => {
  const strategies = [
    { id: "strategy-kamino", provider: "kamino", providerReference: "vault-kamino" },
    { id: "strategy-veda", provider: "veda", providerReference: "vault-kamino" },
  ];
  const positions = [
    { id: "position-kamino", provider: "kamino", providerReference: "vault-kamino" },
  ];
  const exit = (positionId: string, strategyId?: string): Pick<Operation, "intent" | "result"> => ({
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    result:
      strategyId === undefined
        ? null
        : {
            positionId,
            strategyId,
            signature: null,
            source: { walletId: "wallet" },
            settledAmount: null,
            settlementOutcome: null,
          },
  });

  it("takes a deposit's strategy, and the one SDP recorded for a withdrawal", () => {
    const deposit = testEarnOperation();
    expect(earnMovementStrategy(deposit, strategies, positions)).toBe(strategies[0]);
    expect(earnMovementStrategy(exit("position-gone", "strategy-veda"), strategies, [])).toBe(
      strategies[1]
    );
  });

  it("finds an unrecorded withdrawal's strategy through its position's provider and reference", () => {
    // Both strategies share the vault reference; only the provider tells them apart.
    expect(earnMovementStrategy(exit("position-kamino"), strategies, positions)).toBe(
      strategies[0]
    );
    expect(earnMovementStrategy(exit("position-gone"), strategies, positions)).toBeUndefined();
    expect(earnMovementStrategy(exit("position-kamino"), undefined, positions)).toBeUndefined();
  });

  it("names no strategy a recorded id misses, rather than guessing from the position", () => {
    expect(
      earnMovementStrategy(exit("position-kamino", "strategy-retired"), strategies, positions)
    ).toBeUndefined();
  });
});

describe("isEarnMovement", () => {
  it("leaves out a preparation nobody submitted and keeps everything after it", () => {
    expect(
      OPERATION_STATUSES.filter((status) => isEarnMovement(testEarnOperation({ status })))
    ).toEqual(MOVEMENT_OPERATION_STATUSES);
  });

  it("leaves out a cancellation, which its withdrawal's own row shows", () => {
    for (const withdrawal of [testPendingWithdrawal(), testUnpaidWithdrawal()]) {
      expect(isEarnMovement(withdrawal)).toBe(true);
      expect(isEarnMovement(testCancellation(withdrawal))).toBe(false);
      expect(isEarnMovement(testCancellation(withdrawal, { status: "completed" }))).toBe(false);
    }
  });
});

describe("earnInFlightMovementByPosition", () => {
  const result = (positionId: string) => ({
    positionId,
    signature: null,
    source: { walletId: "wallet-1" },
    settledAmount: null,
    settlementOutcome: null,
  });
  const deposit = (id: string, status: Operation["status"], positionId: string) =>
    testEarnOperation({ id, status, result: result(positionId) });
  const withdrawal = (id: string, status: Operation["status"], positionId: string) =>
    testEarnOperation({
      id,
      kind: "earn.withdraw",
      status,
      intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    });

  it("keeps each position's newest movement under way, from a newest-first feed", () => {
    const byPosition = earnInFlightMovementByPosition([
      withdrawal("newest", "settling", "position-a"),
      deposit("older", "submitted", "position-a"),
      deposit("other", "queued", "position-b"),
    ]);

    expect([...byPosition].map(([position, movement]) => [position, movement.id])).toEqual([
      ["position-a", "newest"],
      ["position-b", "other"],
    ]);
  });

  it("skips finished work, preparations and a deposit with no position yet", () => {
    const byPosition = earnInFlightMovementByPosition([
      deposit("done", "completed", "position-a"),
      withdrawal("failed", "failed", "position-a"),
      testEarnOperation({ id: "prepared", status: "prepared", result: result("position-a") }),
      testEarnOperation({ id: "unplaced", status: "submitted", result: null }),
    ]);

    expect(byPosition.size).toBe(0);
    expect(earnInFlightMovementByPosition(undefined).size).toBe(0);
  });

  it("names a withdrawal's position by intent and by the one it recorded", () => {
    const moved = {
      ...withdrawal("exit", "settling", "position-a"),
      result: result("position-b"),
    };

    expect([...earnInFlightMovementByPosition([moved]).keys()]).toEqual([
      "position-a",
      "position-b",
    ]);
    expect(isEarnMovementInFlight(moved)).toBe(true);
  });

  it("places a top-up SDP has not recorded yet, and a recorded position wins", () => {
    const topUp = earnTopUpPosition(
      [
        {
          id: "position-a",
          custodyWalletId: "wallet-1",
          provider: "kamino",
          providerReference: "vault",
        },
      ],
      [{ id: "strategy-kamino", provider: "kamino", providerReference: "vault" }]
    );
    const byPosition = earnInFlightMovementByPosition(
      [
        testEarnOperation({ id: "unsigned", status: "awaiting_signature", result: null }),
        deposit("recorded", "submitted", "position-b"),
      ],
      topUp
    );

    expect([...byPosition].map(([position, movement]) => [position, movement.id])).toEqual([
      ["position-a", "unsigned"],
      ["position-b", "recorded"],
    ]);
  });
});

describe("earnTopUpPosition", () => {
  const intent = (strategyId: string, source: { walletId: string } | { ownerAddress: string }) => ({
    kind: "earn.deposit" as const,
    strategyId,
    source,
    amount: { mint: "mint", value: "1" },
  });
  const positions = [
    { id: "newest", custodyWalletId: "wallet-1", provider: "kamino", providerReference: "vault" },
    { id: "older", custodyWalletId: "wallet-1", provider: "kamino", providerReference: "vault" },
    {
      id: "other-wallet",
      custodyWalletId: "wallet-2",
      provider: "kamino",
      providerReference: "vault",
    },
  ];
  const strategies = [
    { id: "strategy-kamino", provider: "kamino", providerReference: "vault" },
    { id: "strategy-new", provider: "kamino", providerReference: "other-vault" },
  ];

  it("finds the first listed position the deposit's wallet holds in its strategy", () => {
    const topUp = earnTopUpPosition(positions, strategies);

    expect(topUp(intent("strategy-kamino", { walletId: "wallet-1" }))).toBe("newest");
    expect(topUp(intent("strategy-kamino", { walletId: "wallet-2" }))).toBe("other-wallet");
  });

  it("finds nothing for a first deposit, an owner address or a strategy off the shelf", () => {
    const topUp = earnTopUpPosition(positions, strategies);

    expect(topUp(intent("strategy-new", { walletId: "wallet-1" }))).toBeUndefined();
    expect(topUp(intent("strategy-kamino", { walletId: "wallet-3" }))).toBeUndefined();
    expect(topUp(intent("strategy-kamino", { ownerAddress: "owner" }))).toBeUndefined();
    expect(topUp(intent("strategy-gone", { walletId: "wallet-1" }))).toBeUndefined();
    expect(
      earnTopUpPosition(positions, undefined)(intent("strategy-kamino", { walletId: "wallet-1" }))
    ).toBeUndefined();
  });
});

describe("movement rows", () => {
  const result = (
    overrides: Partial<NonNullable<Operation["result"]>>
  ): NonNullable<Operation["result"]> => ({
    positionId: "position-kamino",
    signature: null,
    source: { walletId: "wallet-1" },
    settledAmount: null,
    settlementOutcome: null,
    ...overrides,
  });

  it("names the ask only before completion and ignores premature delivery fields", () => {
    expect(movementTokenAmount(testEarnOperation())).toBeUndefined();
    expect(
      movementTokenAmount(
        testEarnOperation({
          status: "submitted",
          result: result({
            settlementOutcome: "delivered",
            settledAmount: { mint: USDC, value: "200" },
          }),
        })
      )
    ).toEqual({ mint: USDC, value: "250" });
    expect(
      movementTokenAmount(
        withdrawal({
          result: result({
            settledAmount: { mint: USDC, value: "500.12" },
            settlementOutcome: "delivered",
          }),
        })
      )
    ).toEqual({ mint: USDC, value: "500.12" });
    // Asked in shares or as everything, a withdrawal names no token amount until it delivers.
    expect(movementTokenAmount(withdrawal())).toBeUndefined();
    expect(
      movementTokenAmount(
        withdrawal({
          intent: {
            kind: "earn.withdraw",
            positionId: "position-kamino",
            amount: { kind: "shares", value: "12.5" },
          },
        })
      )
    ).toBeUndefined();
    // A recovery's settled amount is the shares it returned, never proceeds.
    expect(
      movementTokenAmount(
        withdrawal({
          result: result({
            settledAmount: { mint: "share-kamino", value: "119.5" },
            settlementOutcome: "recovered",
          }),
        })
      )
    ).toBeUndefined();
  });

  it("names what a cancelled movement asked to move, unless SDP can prove the shares it gave back", () => {
    const ask = { kind: "token", mint: USDC, value: "100" } as const;
    const cancelled = (changes: Parameters<typeof result>[0]) =>
      movementTokenAmount(
        withdrawal({
          status: "cancelled",
          intent: { kind: "earn.withdraw", positionId: "position-kamino", amount: ask },
          result: result(changes),
        })
      );
    expect(movementTokenAmount(testEarnOperation({ status: "cancelled" }))).toEqual({
      mint: USDC,
      value: "250",
    });
    expect(cancelled({})).toEqual(ask);
    expect(cancelled({ settlementOutcome: "cancelled" })).toEqual(ask);
    const returned = { mint: "share-kamino", value: "119.5" };
    expect(cancelled({ settlementOutcome: "cancelled", settledAmount: returned })).toBeUndefined();
  });

  it("signs only a proven wallet debit or credit", () => {
    const delivered = result({
      settlementOutcome: "delivered",
      settledAmount: { mint: USDC, value: "6.999" },
    });
    expect(movementAmountSign(testEarnOperation({ result: delivered }))).toBe("−");
    expect(movementAmountSign(testEarnOperation({ status: "settling", result: delivered }))).toBe(
      ""
    );
    expect(movementAmountSign(testEarnOperation())).toBe("");
    expect(movementAmountSign(withdrawal({ result: delivered }))).toBe("+");
  });

  it("leaves a movement that moved nothing unsigned", () => {
    expect(movementAmountSign(testEarnOperation({ status: "failed" }))).toBe("");
    expect(movementAmountSign(testEarnOperation({ status: "cancelled" }))).toBe("");
    // A queued request the provider cancelled returned the shares; nothing was paid out.
    expect(
      movementAmountSign(
        withdrawal({ status: "cancelled", result: result({ settlementOutcome: "cancelled" }) })
      )
    ).toBe("");
    expect(
      movementAmountSign(withdrawal({ result: result({ settlementOutcome: "recovered" }) }))
    ).toBe("");
  });
});

describe("earnCustodyStrategiesInFlight", () => {
  const strategies = [
    { id: "strategy-kamino", provider: "kamino", providerReference: "vault" },
    { id: "strategy-veda", provider: "veda", providerReference: "fund" },
  ];
  const positions = [{ id: "position-veda", provider: "veda", providerReference: "fund" }];
  const vault = earnStrategyReferenceKey("kamino", "vault");
  const fund = earnStrategyReferenceKey("veda", "fund");
  const deposit = (
    status: Operation["status"],
    source: { walletId: string } | { ownerAddress: string } = { walletId: "wallet-1" },
    strategyId = "strategy-kamino"
  ) =>
    testEarnOperation({
      status,
      intent: { kind: "earn.deposit", strategyId, source, amount: { mint: "mint", value: "1" } },
    });
  const withdrawal = (status: Operation["status"], positionId = "position-veda") =>
    testEarnOperation({
      kind: "earn.withdraw",
      status,
      intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    });
  const inFlight = (...operations: Operation[]) => {
    const { sdp, provider } = earnCustodyStrategiesInFlight(operations, strategies, positions);
    return { sdp: [...sdp], provider: [...provider] };
  };

  it.each(SDP_PROGRESS_OPERATION_STATUSES)(
    "names the strategy of a custody deposit SDP has %s",
    (status) => {
      expect(inFlight(deposit(status))).toEqual({ sdp: [vault], provider: [] });
    }
  );

  it("names a withdrawal's strategy by its position, apart once it waits on its provider", () => {
    expect(inFlight(withdrawal("submitted"))).toEqual({ sdp: [fund], provider: [] });
    expect(inFlight(withdrawal("settling"), deposit("settling"))).toEqual({
      sdp: [],
      provider: [fund, vault],
    });
  });

  it("skips owner addresses, work not under way and holdings neither read names", () => {
    expect(
      inFlight(
        deposit("submitted", { ownerAddress: "owner" }),
        ...OPERATION_STATUSES.filter(
          (status) => !isSdpProgressOperationStatus(status) && status !== "settling"
        ).map((status) => deposit(status)),
        deposit("submitted", { walletId: "wallet-1" }, "strategy-gone"),
        withdrawal("submitted", "position-gone")
      )
    ).toEqual({ sdp: [], provider: [] });
    expect(earnCustodyStrategiesInFlight(undefined, strategies, positions)).toEqual({
      sdp: new Set(),
      provider: new Set(),
    });
  });
});

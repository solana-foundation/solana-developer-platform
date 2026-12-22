import { EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES } from "@sdp/types/earn";
import {
  isTerminalOperationStatus,
  MOVEMENT_OPERATION_STATUSES,
  type Operation,
  UNSUCCESSFUL_OPERATION_STATUSES,
} from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import { translateEnglish } from "@/test/i18n";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { earnMovementAmount } from "./earn-movement-amount";
import { isEarnMovement } from "./earn-movement-status";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const USDG = requiredWellKnownMint("USDG", "mainnet-beta");
const PYUSD = requiredWellKnownMint("PYUSD", "mainnet-beta");
const USDY = requiredWellKnownMint("USDY", "mainnet-beta");
const SHARES = "Share1111111111111111111111111111111111111";

const IN_FLIGHT = MOVEMENT_OPERATION_STATUSES.filter(
  (status) => !isTerminalOperationStatus(status)
);

type OpenRequestStatus = (typeof EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)[number];
/** Whether each open provider request can still be paid, and so keeps what its route quoted. */
const STILL_PAYABLE = {
  creating: true,
  pending: true,
  fulfillable: true,
  expired_cancelable: false,
  cancelling: false,
  closed_or_unknown: false,
} as const satisfies Record<OpenRequestStatus, boolean>;

type Result = NonNullable<Operation["result"]>;
type Ask = Extract<Operation["intent"], { kind: "earn.withdraw" }>["amount"];

const { terms: noTerms } = testEarnOperation();

function amountOf(operation: Operation) {
  if (!isEarnMovement(operation)) throw new Error("Activity never lists a preparation");
  return earnMovementAmount(operation, "en", translateEnglish);
}

const deposit = (overrides: Partial<Operation> = {}) => testEarnOperation(overrides);

const withdrawal = (overrides: Partial<Operation> = {}, amount: Ask = { kind: "all" }) =>
  testEarnOperation({
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "position-kamino", amount },
    ...overrides,
  });

const settled = (
  settledAmount: Result["settledAmount"],
  overrides: Partial<Result> = {}
): Result => ({
  positionId: "position-kamino",
  signature: "signature",
  source: { walletId: "wallet-1" },
  settledAmount,
  settlementOutcome: "delivered",
  ...overrides,
});

const recovery = (mechanism: string): Operation["terms"]["options"] => [
  {
    id: `${mechanism}:request`,
    label: "Recover",
    settlement: "instant",
    estimatedSeconds: null,
    mechanism,
  },
];

describe("earnMovementAmount", () => {
  it("values a proven debit or payout at face value, and signs it", () => {
    expect(amountOf(deposit({ result: settled({ mint: USDC, value: "1234.567" }) }))).toEqual({
      figure: "−$1,234.56",
      note: "1,234.56 USDC",
      noteHidden: true,
    });
    expect(amountOf(withdrawal({ result: settled({ mint: USDG, value: "105.5" }) }))).toEqual({
      figure: "+$105.50",
      note: "105.50 USDG",
      noteHidden: false,
    });
  });

  it("values a swapped payout by what the swap delivered, never the exit before it", () => {
    const quote = { mint: PYUSD, value: "104.9" };
    const terms = {
      ...noTerms,
      estimate: { mint: USDC, value: "105" },
      payout: {
        swapInput: { mint: USDC, value: "105" },
        quotedOutput: quote,
        minimumOutput: { mint: PYUSD, value: "104" },
      },
    };
    const exit = { mint: USDC, value: "105.2" };
    expect(
      amountOf(
        withdrawal({
          terms,
          result: settled(exit, { settledPayout: { mint: PYUSD, value: "104.87" } }),
        })
      )
    ).toEqual({ figure: "+$104.87", note: "104.87 PYUSD", noteHidden: false });
    expect(amountOf(withdrawal({ status: "settling", terms }))).toEqual({
      figure: "$104.90",
      note: "Estimate",
    });
    // SDP has not observed the swap's output, so nothing is known to have been paid.
    expect(amountOf(withdrawal({ terms, result: settled(exit, { settledPayout: null }) }))).toEqual(
      { figure: "—" }
    );
  });

  it("leaves a swap-funded deposit unsigned, since the wallet paid in another token", () => {
    const terms = {
      ...noTerms,
      inputAmount: { mint: PYUSD, value: "7.01" },
      swap: {
        quotedOutput: { mint: USDC, value: "7.001" },
        depositAmount: { mint: USDC, value: "7" },
      },
    };
    expect(
      amountOf(deposit({ terms, result: settled({ mint: USDC, value: "6.999999" }) })).figure
    ).toBe("$6.99");
    expect(amountOf(deposit({ status: "submitted", terms }))).toEqual({
      figure: "$7.01",
      note: "7.01 PYUSD",
      noteHidden: false,
    });
  });

  it.each(IN_FLIGHT)(
    "shows a %s deposit's own amount, unsigned and never as an estimate",
    (status) => {
      // A deposit's estimate is in shares, which are no measure of its dollars.
      const terms = { ...noTerms, estimate: { mint: SHARES, value: "240" } };
      expect(amountOf(deposit({ status, terms }))).toEqual({
        figure: "$250.00",
        note: "250.00 USDC",
        noteHidden: true,
      });
    }
  );

  it.each(IN_FLIGHT)(
    "labels a %s withdrawal's quote an estimate, whatever it asked for",
    (status) => {
      const terms = { ...noTerms, estimate: { mint: USDC, value: "99.875" } };
      const asks: Ask[] = [
        { kind: "all" },
        { kind: "shares", value: "12.5" },
        { kind: "token", mint: USDC, value: "100" },
      ];
      for (const ask of asks) {
        expect(amountOf(withdrawal({ status, terms }, ask))).toEqual({
          figure: "$99.87",
          note: "Estimate",
        });
      }
      // A delivery recorded before the movement completes is not proof of one.
      expect(
        amountOf(withdrawal({ status, terms, result: settled({ mint: USDC, value: "5" }) }))
      ).toEqual({ figure: "$99.87", note: "Estimate" });
    }
  );

  it.each(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)(
    "estimates a payout on a %s request only while it can still be paid",
    (request) => {
      const waiting = (ask: Ask) =>
        amountOf(
          withdrawal(
            {
              status: "settling",
              resourceRef: { kind: "earn.withdrawal_request", id: "request-1" },
              terms: { ...noTerms, estimate: { mint: USDC, value: "25.8" } },
              result: settled(null, {
                settlementOutcome: null,
                withdrawalRequest: {
                  status: request,
                  paymentCanStartAt: null,
                  sharesRecoverableAfter: null,
                },
              }),
            },
            ask
          )
        );
      const asked: [Ask, ReturnType<typeof amountOf>][] = [
        [{ kind: "all" }, { figure: "All holdings", note: "Requested" }],
        [
          { kind: "shares", value: "12.5" },
          { figure: "12.50 shares", note: "Requested" },
        ],
        [
          { kind: "token", mint: USDC, value: "26" },
          { figure: "$26.00", note: "Requested" },
        ],
        [
          { kind: "token", mint: USDY, value: "1.5" },
          { figure: "1.50 USDY", note: "Requested\nNo USD price" },
        ],
      ];
      for (const [ask, requested] of asked) {
        expect(waiting(ask)).toEqual(
          STILL_PAYABLE[request] ? { figure: "$25.80", note: "Estimate" } : requested
        );
      }
    }
  );

  it.each<[Ask, string]>([
    [{ kind: "all" }, "All holdings requested"],
    [{ kind: "shares", value: "12.5" }, "12.50 shares requested"],
    [{ kind: "token", mint: USDC, value: "100" }, "100.00 USDC requested"],
  ])("never values a withdrawal its provider quoted nothing for: %o", (ask, note) => {
    expect(amountOf(withdrawal({ status: "settling" }, ask))).toEqual({
      figure: "Set when paid",
      note,
    });
  });

  it("keeps a token with no USD price in its own units, and says so", () => {
    const unpriced = "No USD price";
    expect(amountOf(deposit({ result: settled({ mint: USDY, value: "1.5" }) }))).toEqual({
      figure: "−1.50 USDY",
      note: unpriced,
    });
    // Its route's quote, never the "All holdings" it asked for.
    const quoted = { ...noTerms, estimate: { mint: USDY, value: "1.5" } };
    expect(amountOf(withdrawal({ status: "settling", terms: quoted }))).toEqual({
      figure: "1.50 USDY",
      note: `Estimate\n${unpriced}`,
    });
    // The ticker alone proves nothing: anyone can mint a token and call it USDC.
    expect(amountOf(deposit({ result: settled({ mint: SHARES, value: "20" }) })).note).toBe(
      unpriced
    );
  });

  it.each(UNSUCCESSFUL_OPERATION_STATUSES)(
    "shows what a %s movement asked for, unsigned, since nothing moved",
    (status) => {
      expect(amountOf(deposit({ status })).figure).toBe("$250.00");
      const ask: Ask = { kind: "token", mint: USDC, value: "100" };
      // Its quote went with it: no payout is coming.
      const terms = { ...noTerms, estimate: { mint: USDC, value: "99" } };
      expect(amountOf(withdrawal({ status, terms }, ask)).figure).toBe("$100.00");
      expect(amountOf(withdrawal({ status, terms }))).toEqual({ figure: "All holdings" });
    }
  );

  it("gives no dollars to returned shares, a recovery or an unproven delivery", () => {
    const shares = { mint: SHARES, value: "10" };
    expect(
      amountOf(
        withdrawal(
          { status: "cancelled", result: settled(shares, { settlementOutcome: "cancelled" }) },
          { kind: "token", mint: USDC, value: "100" }
        )
      )
    ).toEqual({ figure: "10.00 shares" });
    const escrow = {
      ...noTerms,
      inputAmount: shares,
      estimate: shares,
      options: recovery("recover_expired_escrow"),
    };
    expect(amountOf(withdrawal({ status: "settling", terms: escrow }))).toEqual({
      figure: "10.00 shares",
    });
    const release = { ...noTerms, options: recovery("release_current_redemption") };
    expect(amountOf(withdrawal({ status: "settling", terms: release }))).toEqual({ figure: "—" });
    expect(amountOf(withdrawal({ result: settled(null) }))).toEqual({ figure: "—" });
    expect(amountOf(deposit())).toEqual({ figure: "—" });
  });

  it("reads an amount under a cent as less than one, never zero", () => {
    expect(amountOf(deposit({ result: settled({ mint: USDC, value: "0.004" }) })).figure).toBe(
      "−<$0.01"
    );
  });
});

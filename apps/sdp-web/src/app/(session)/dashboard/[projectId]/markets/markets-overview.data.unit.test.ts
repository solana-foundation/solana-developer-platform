import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnCustodyPosition } from "./earn/earn-data";
import {
  earnedUsdTotal,
  heldStrategies,
  movementAmountSign,
  movementTokenAmount,
  recentEarnMovements,
  resolveMarketsHeroState,
} from "./markets-overview.data";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const UNKNOWN_MINT = "UnknownMint111111111111111111111111111111111";
/** The allocation's witness when every wallet's shares have a position behind them. */
const NOTHING_UNRECORDED: ReadonlySet<string> = new Set();

function position(overrides: Partial<EarnCustodyPosition> = {}): EarnCustodyPosition {
  return {
    id: "position-kamino",
    provider: "kamino",
    providerReference: "vault-kamino",
    label: "Kamino Vault USDC",
    custodyWalletId: "wallet-1",
    tokenMint: USDC,
    shareMint: "share-kamino",
    createdAt: "2026-11-01T00:00:00Z",
    closedAt: null,
    feeSponsored: true,
    shares: "100",
    tokenValue: "2515.66",
    earned: "15.66",
    ...overrides,
  };
}

function strategy(
  overrides: Partial<EarnCoreStrategy> = {}
): Pick<
  EarnCoreStrategy,
  "currentApy" | "name" | "provider" | "providerReference" | "rate" | "shareMint"
> {
  return {
    name: "Kamino Vault USDC",
    provider: "kamino",
    providerReference: "vault-kamino",
    shareMint: "share-kamino",
    currentApy: "0.05",
    rate: {
      value: "0.0641",
      measure: "apy",
      basis: "provider_reported",
      observedAt: "2026-12-01T00:00:00Z",
      source: { provider: "kamino", providerReference: "vault-kamino" },
    },
    ...overrides,
  };
}

const withdrawal = (overrides: Partial<Operation> = {}) =>
  testEarnOperation({
    id: "withdrawal-1",
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "position-kamino", amount: { kind: "all" } },
    ...overrides,
  });

describe("resolveMarketsHeroState", () => {
  const allocation = (deployedValue: string | undefined, availableCash: string | undefined) => ({
    deployedValue,
    availableCash,
  });
  const read = (operations: Operation[] = []) => ({ operations, failed: false });
  const hero = (
    input: Partial<Parameters<typeof resolveMarketsHeroState>[0]> = {}
  ): ReturnType<typeof resolveMarketsHeroState> =>
    resolveMarketsHeroState({
      failed: false,
      loading: false,
      allocation: allocation("0", "0"),
      movements: read(),
      ...input,
    });

  it("waits for the first reads, and fails when one never read", () => {
    expect(hero({ loading: true, allocation: allocation(undefined, undefined) })).toBe("loading");
    expect(hero({ failed: true, loading: true, allocation: allocation("10", "5") })).toBe("failed");
  });

  it("is zero only with nothing in strategies and no stablecoin to deposit", () => {
    expect(hero()).toBe("zero");
    // Funded but nothing deposited: the design has no state for it, so it reads ready at $0.00.
    expect(hero({ allocation: allocation("0", "4910.34") })).toBe("ready");
    expect(hero({ allocation: allocation("3719.58", "0") })).toBe("ready");
  });

  it("never calls an unknown figure zero", () => {
    expect(hero({ allocation: allocation(undefined, "0") })).toBe("ready");
    expect(hero({ allocation: allocation("0", undefined) })).toBe("ready");
  });

  it("claims zero only once the feed shows nothing on the move", () => {
    expect(hero({ movements: { operations: undefined, failed: false } })).toBe("loading");
    expect(hero({ movements: { operations: undefined, failed: true } })).toBe("ready");
    expect(hero({ movements: read([testEarnOperation({ status: "settling" })]) })).toBe("ready");
    expect(hero({ movements: read([withdrawal({ status: "queued" })]) })).toBe("ready");
    // Finished work and a preparation nobody submitted leave nothing on the move.
    expect(
      hero({
        movements: read([
          testEarnOperation(),
          withdrawal({ status: "failed" }),
          testEarnOperation({ id: "p", status: "prepared" }),
        ]),
      })
    ).toBe("zero");
  });
});

describe("heldStrategies", () => {
  it("names each held strategy from the shelf with its shown rate, largest first", () => {
    const held = heldStrategies(
      [
        position({
          id: "position-steak",
          provider: "veda",
          providerReference: "vault-steak",
          label: "steak position",
          tokenValue: "1203.92",
        }),
        position(),
      ],
      [
        strategy(),
        strategy({
          name: "Steakhouse USDC",
          provider: "veda",
          providerReference: "vault-steak",
          rate: { ...strategy().rate, value: null },
          currentApy: "0.0702",
        }),
      ],
      NOTHING_UNRECORDED
    );
    expect(held.rows.map(({ name, rate, value }) => ({ name, rate, value }))).toEqual([
      { name: "Kamino Vault USDC", rate: "0.0641", value: "2515.66" },
      // An observed rate the provider has not published yet shows none, as the shelf row does.
      { name: "Steakhouse USDC", rate: undefined, value: "1203.92" },
    ]);
    expect(held.more).toBeUndefined();
  });

  it("sums one strategy across wallets, counting a par intermediate, and leaves closed ones out", () => {
    const held = heldStrategies(
      [
        position({ tokenValue: "100" }),
        position({
          id: "position-kamino-2",
          custodyWalletId: "wallet-2",
          tokenValue: "50.5",
          parIntermediate: { mint: USDC, amount: "1", withdrawableAmount: "1", tokenValue: "1" },
        }),
        position({ id: "closed", closedAt: "2026-11-02T00:00:00Z", tokenValue: "999" }),
        position({ id: "empty", custodyWalletId: "wallet-3", shares: "0", tokenValue: "0" }),
      ],
      [strategy()],
      NOTHING_UNRECORDED
    );
    expect(held.rows).toHaveLength(1);
    expect(held.rows[0]?.value).toBe("151.5");
  });

  it("keeps an unknown value unknown and sorts it last", () => {
    const held = heldStrategies(
      [
        position({ tokenValue: undefined }),
        position({
          id: "other",
          providerReference: "vault-other",
          label: "Other",
          tokenValue: "1",
        }),
      ],
      undefined,
      NOTHING_UNRECORDED
    );
    expect(held.rows.map(({ name, value }) => [name, value])).toEqual([
      ["Other", "1"],
      ["Kamino Vault USDC", undefined],
    ]);
    // Off the shelf (or before it reads), a strategy shows no rate.
    expect(held.rows.every(({ rate }) => rate === undefined)).toBe(true);
  });

  it("names three, and past three sums the rest in the last row's place", () => {
    const positions = ["5", "4", "3", "2", "1"].map((value) =>
      position({
        id: `position-${value}`,
        providerReference: `vault-${value}`,
        label: `Vault ${value}`,
        tokenValue: value,
      })
    );
    expect(
      heldStrategies(positions.slice(0, 3), [], NOTHING_UNRECORDED).rows.map(({ name }) => name)
    ).toEqual(["Vault 5", "Vault 4", "Vault 3"]);
    const held = heldStrategies(positions, [], NOTHING_UNRECORDED);
    expect(held.rows.map(({ name }) => name)).toEqual(["Vault 5", "Vault 4"]);
    expect(held.more).toEqual({ count: 3, value: "6" });
  });

  it("leaves the rest's total unknown when one of them is not in dollars", () => {
    const held = heldStrategies(
      ["4", "3", "2", "1"].map((value) =>
        position({
          id: `position-${value}`,
          providerReference: `vault-${value}`,
          tokenValue: value,
          tokenMint: value === "1" ? UNKNOWN_MINT : USDC,
        })
      ),
      [],
      NOTHING_UNRECORDED
    );
    expect(held.more).toEqual({ count: 2, value: undefined });
  });

  it("withholds a row's value where Strategies withholds it", () => {
    const positions = [
      position(),
      position({
        id: "position-steak",
        providerReference: "vault-steak",
        label: "Steakhouse USDC",
        shareMint: "share-steak",
        tokenValue: "40",
      }),
    ];
    // A wallet holds Kamino's shares with no position behind them: its recorded sum is a floor.
    const floor = heldStrategies(positions, [strategy()], new Set(["share-kamino"]));
    expect(floor.rows.map(({ name, value }) => [name, value])).toEqual([
      ["Steakhouse USDC", "40"],
      ["Kamino Vault USDC", undefined],
    ]);
    // Without the witness nothing can be stated.
    expect(
      heldStrategies(positions, [strategy()], undefined).rows.every(
        ({ value }) => value === undefined
      )
    ).toBe(true);
  });
});

describe("earnedUsdTotal", () => {
  it("sums what the open positions earned, a loss included", () => {
    expect(
      earnedUsdTotal([
        position({ earned: "19.58" }),
        position({ id: "loss", providerReference: "vault-loss", earned: "-0.08" }),
        position({
          id: "closed",
          providerReference: "vault-c",
          closedAt: "2026-11-02T00:00:00Z",
          earned: "500",
        }),
      ])
    ).toBe("19.5");
    expect(earnedUsdTotal([position({ earned: "-2.25" })])).toBe("-2.25");
  });

  it("is zero with nothing open and unknown before the read", () => {
    expect(earnedUsdTotal([])).toBe("0");
    expect(earnedUsdTotal(undefined)).toBeUndefined();
  });

  it.each<[string, EarnCustodyPosition[]]>([
    ["a figure is null", [position({ earned: null })]],
    ["a figure is malformed", [position({ earned: "1e3" })]],
    ["a deposit token is not a USD stablecoin", [position({ tokenMint: UNKNOWN_MINT })]],
    [
      "two positions share one wallet's balance in a strategy",
      [position({ earned: "10" }), position({ id: "twin", earned: "4" })],
    ],
  ])("is unknown when %s", (_case, positions) => {
    expect(earnedUsdTotal(positions)).toBeUndefined();
  });
});

describe("recentEarnMovements", () => {
  it("lists the five newest movements, leaving out preparations nobody submitted", () => {
    const operations = [
      testEarnOperation({ id: "prepared", status: "prepared", createdAt: "2026-11-20T00:00:00Z" }),
      ...["11", "12", "13", "14", "15", "16"].map((day) =>
        testEarnOperation({ id: `op-${day}`, createdAt: `2026-11-${day}T00:00:00Z` })
      ),
    ];
    expect(recentEarnMovements(operations)?.map(({ id }) => id)).toEqual([
      "op-16",
      "op-15",
      "op-14",
      "op-13",
      "op-12",
    ]);
    expect(recentEarnMovements(undefined)).toBeUndefined();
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

  it("shows what was delivered, else the token amount asked", () => {
    expect(movementTokenAmount(testEarnOperation())).toEqual({ mint: USDC, value: "250" });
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

  it("signs a deposit out of the wallet and a withdrawal back into it", () => {
    expect(movementAmountSign(testEarnOperation())).toBe("−");
    expect(movementAmountSign(testEarnOperation({ status: "settling" }))).toBe("−");
    expect(movementAmountSign(withdrawal())).toBe("+");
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

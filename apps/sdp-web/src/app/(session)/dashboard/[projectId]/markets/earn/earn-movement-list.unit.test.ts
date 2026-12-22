import type { Operation, OperationSource } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import {
  type EarnMovementQuery,
  earnActivityParams,
  earnMovementReads,
  isEarnMovementQueryActive,
  matchesEarnMovementHistory,
  matchesEarnMovementQuery,
  readEarnActivityParams,
} from "./earn-movement-list";
import { type EarnMovement, isEarnMovement } from "./earn-movement-status";

const query = (changes: EarnMovementQuery = {}): EarnMovementQuery => changes;

const TREASURY = { walletId: "cwlt_treasury" };
const CUSTOMER = { ownerAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" };

/** An operation the list counts, narrowed by the same guard the list uses. */
function movement(changes: Partial<Operation> = {}): EarnMovement {
  const operation = testEarnOperation(changes);
  if (!isEarnMovement(operation)) throw new Error(`A ${operation.status} operation is no movement`);
  return operation;
}

/** A withdrawal SDP has not recorded a movement for, so it names no strategy itself. */
const unrecordedExit = (changes: Partial<Operation> = {}) =>
  movement({
    id: "exit",
    kind: "earn.withdraw",
    status: "settling",
    intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
    ...changes,
  });

describe("readEarnActivityParams", () => {
  type Offer = Parameters<typeof readEarnActivityParams>[1];
  const read = (params: Record<string, string | null>, offer: Partial<Offer> = {}) => {
    const url = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) if (value !== null) url.set(name, value);
    return readEarnActivityParams(url, {
      scope: "organization",
      shelf: [{ id: "strategy" }],
      wallets: [{ id: TREASURY.walletId }],
      ...offer,
    });
  };
  const whole = { landing: false, retired: {}, waitingFor: null };

  it("reads back the Filter and the page the URL was given", () => {
    const narrowed = query({
      kind: "earn.deposit",
      word: "deposited",
      strategyId: "strategy",
      wallet: TREASURY,
    });
    expect(read(earnActivityParams(narrowed, 3))).toEqual({ ...whole, query: narrowed, page: 3 });
    expect(read(earnActivityParams(query()))).toEqual({ ...whole, query: query(), page: 1 });
    for (const scope of ["customers", "all"] as const) {
      const params = earnActivityParams(query({ wallet: CUSTOMER }), 2);
      const expected = { ...whole, query: query({ wallet: CUSTOMER }), page: 2 };
      expect(read(params, { scope })).toEqual(expected);
    }
  });

  it("drops a strategy or wallet the Filter does not offer, and opens on the first page", () => {
    const gone = { wallet: { walletId: "cwlt_gone" }, strategyId: "gone" };
    expect(read(earnActivityParams({ kind: "earn.deposit", ...gone }, 3))).toEqual({
      ...whole,
      query: { kind: "earn.deposit" },
      page: 1,
      retired: { activityStrategy: null, activityWallet: null },
    });
    // The API refuses either wallet in a scope that lists none of its kind.
    const retired = { activityWallet: null };
    expect(read(earnActivityParams({ wallet: CUSTOMER })).retired).toEqual(retired);
    const inCustomers = read(earnActivityParams({ wallet: TREASURY }), { scope: "customers" });
    expect(inCustomers.retired).toEqual(retired);
    // Nor does it take an address cut short, however often it is asked.
    const cutShort = { activityWallet: CUSTOMER.ownerAddress.slice(0, 42) };
    expect(read(cutShort, { scope: "customers" }).retired).toEqual(retired);
    expect(read(cutShort, { scope: "all" }).retired).toEqual(retired);
  });

  it("waits for the list that says whether the Filter offers what the URL names", () => {
    const both = earnActivityParams({ strategyId: "strategy", wallet: TREASURY });
    expect(read(both, { shelf: undefined, wallets: undefined }).waitingFor).toBe("shelf");
    expect(read(both, { wallets: undefined })).toEqual({
      ...whole,
      query: { strategyId: "strategy" },
      page: 1,
      waitingFor: "wallets",
    });
    // No list holds every customer, and an address is only ever a customer's.
    const customer = earnActivityParams({ wallet: CUSTOMER });
    expect(read(customer, { scope: "all", wallets: undefined })).toMatchObject({
      query: { wallet: CUSTOMER },
      waitingFor: null,
    });
    const unnamed = { shelf: undefined, wallets: undefined };
    expect(read(earnActivityParams({ word: "expired" }), unnamed).waitingFor).toBeNull();
  });

  it("reads no filter beside the movement a link names", () => {
    const linked = { ...earnActivityParams({ kind: "earn.deposit" }, 3), transaction: "movement" };
    expect(read(linked)).toEqual({ ...whole, query: {}, page: 1, landing: true });
  });

  it("reads a field that does not parse as if it were absent", () => {
    const unknown = { activityKind: "earn.swap", activityStatus: "lost" };
    for (const activityPage of ["", "0", "-2", "1.5", "two", "1e400", "9007199254740993"]) {
      expect(read({ ...unknown, activityPage })).toEqual({ ...whole, query: {}, page: 1 });
    }
    // No wallet's id is empty or longer than the API takes, so neither waits for the wallets.
    for (const activityWallet of ["", "w".repeat(257)]) {
      const unreadable = { activityStrategy: "", activityWallet };
      expect(read(unreadable, { shelf: undefined, wallets: undefined })).toEqual({
        ...whole,
        query: {},
        page: 1,
      });
    }
  });
});

describe("earnMovementReads", () => {
  it("reads nothing beyond the feed without a filter", () => {
    expect(earnMovementReads(query())).toEqual({ history: null, active: null, never: false });
  });

  it("answers an in-flight word from the feed's active set, which is whole", () => {
    expect(earnMovementReads(query({ word: "withdrawing" }))).toEqual({
      history: null,
      active: null,
      never: false,
    });
    for (const word of [
      "depositPending",
      "withdrawalPending",
      "withdrawalExpired",
      "cancelling",
    ] as const) {
      expect(earnMovementReads(query({ word })).history).toBeNull();
    }
    // A strategy or wallet still needs the API to say which active work is its own.
    expect(earnMovementReads(query({ word: "depositing", strategyId: "strategy" }))).toEqual({
      history: null,
      active: { kind: "earn.deposit", strategyId: "strategy" },
      never: false,
    });
    expect(earnMovementReads(query({ word: "withdrawing", wallet: TREASURY }))).toEqual({
      history: null,
      active: { kind: "earn.withdraw", ...TREASURY },
      never: false,
    });
  });

  it.each<[EarnMovementQuery["word"], Operation["kind"] | undefined, string]>([
    ["deposited", "earn.deposit", "completed"],
    ["depositFailed", "earn.deposit", "failed"],
    ["expired", undefined, "failed"],
    ["withdrawn", "earn.withdraw", "completed"],
    ["withdrawalFailed", "earn.withdraw", "failed"],
    ["cancelled", undefined, "cancelled"],
  ])("reads %s history from the stored status it shares", (word, kind, status) => {
    expect(earnMovementReads(query({ word }))).toEqual({
      history: { kind, status, strategyId: undefined, word },
      active: null,
      never: false,
    });
  });

  it("reads a direction's or a strategy's movements, active work included", () => {
    expect(earnMovementReads(query({ kind: "earn.withdraw" })).history).toEqual({
      kind: "earn.withdraw",
      status: "movement",
      strategyId: undefined,
      word: undefined,
    });
    expect(earnMovementReads(query({ strategyId: "strategy" }))).toEqual({
      history: { kind: undefined, status: "movement", strategyId: "strategy", word: undefined },
      active: { kind: undefined, strategyId: "strategy" },
      never: false,
    });
  });

  it("asks the API for a wallet's movements, active work included, beside any other filter", () => {
    expect(earnMovementReads(query({ wallet: TREASURY }))).toEqual({
      history: { ...TREASURY, status: "movement" },
      active: TREASURY,
      never: false,
    });
    expect(
      earnMovementReads(query({ wallet: TREASURY, strategyId: "strategy", word: "deposited" }))
    ).toEqual({
      history: {
        ...TREASURY,
        kind: "earn.deposit",
        strategyId: "strategy",
        status: "completed",
        word: "deposited",
      },
      active: { ...TREASURY, kind: "earn.deposit", strategyId: "strategy" },
      never: false,
    });
  });

  it("asks for a customer's wallet by its address, from the scope's own history alone", () => {
    for (const scope of ["customers", "all"] as const) {
      expect(earnMovementReads(query({ wallet: CUSTOMER }), scope)).toEqual({
        history: { scope, ...CUSTOMER, status: "movement" },
        active: null,
        never: false,
      });
    }
  });

  it("reads nothing for a direction its word contradicts", () => {
    expect(earnMovementReads(query({ kind: "earn.deposit", word: "withdrawn" }))).toEqual({
      history: null,
      active: null,
      never: true,
    });
  });
});

describe("matchesEarnMovementQuery", () => {
  const listed = (...ids: string[]): ReadonlySet<string> => new Set(ids);

  it("matches the word a row reads now, not the stored status a read matched", () => {
    const landed = movement({ status: "completed" });
    expect(matchesEarnMovementQuery(landed, query({ word: "deposited" }), listed())).toBe(true);
    // Whatever a read listed, the row's own word decides.
    expect(matchesEarnMovementQuery(landed, query({ word: "depositing" }), listed(landed.id))).toBe(
      false
    );
    expect(matchesEarnMovementHistory(landed, { kind: "earn.withdraw" })).toBe(false);
  });

  it("places a row in a strategy by the strategy it names, else by the API's reads", () => {
    const deposit = movement();
    expect(
      matchesEarnMovementQuery(deposit, query({ strategyId: "strategy-kamino" }), listed())
    ).toBe(true);
    expect(matchesEarnMovementQuery(deposit, query({ strategyId: "other" }), listed())).toBe(false);
    const exit = unrecordedExit();
    expect(matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), listed())).toBe(false);
    expect(matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), listed("exit"))).toBe(
      true
    );
  });

  it("places a row in a wallet by the wallet it names, else by the API's reads", () => {
    const from = (source: OperationSource) =>
      movement({
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy",
          source,
          amount: { mint: "mint", value: "1" },
        },
      });
    const inTreasury = query({ wallet: TREASURY });
    expect(matchesEarnMovementQuery(from(TREASURY), inTreasury, listed())).toBe(true);
    expect(matchesEarnMovementQuery(from({ walletId: "cwlt_ops" }), inTreasury, listed())).toBe(
      false
    );
    expect(matchesEarnMovementQuery(from(CUSTOMER), inTreasury, listed())).toBe(false);
    expect(matchesEarnMovementQuery(from(CUSTOMER), query({ wallet: CUSTOMER }), listed())).toBe(
      true
    );
    for (const other of [
      TREASURY,
      { ownerAddress: "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH" },
    ]) {
      expect(matchesEarnMovementQuery(from(other), query({ wallet: CUSTOMER }), listed())).toBe(
        false
      );
    }
    expect(matchesEarnMovementQuery(unrecordedExit(), inTreasury, listed())).toBe(false);
    expect(matchesEarnMovementQuery(unrecordedExit(), inTreasury, listed("exit"))).toBe(true);
  });

  it("asks the API about a strategy a recorded withdrawal leaves unnamed, whatever its wallet", () => {
    const recorded = unrecordedExit({
      result: {
        positionId: "position",
        source: TREASURY,
        signature: null,
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    const both = query({ wallet: TREASURY, strategyId: "strategy" });
    expect(matchesEarnMovementQuery(recorded, query({ wallet: TREASURY }), listed())).toBe(true);
    expect(matchesEarnMovementQuery(recorded, both, listed())).toBe(false);
    expect(matchesEarnMovementQuery(recorded, both, listed("exit"))).toBe(true);
  });
});

describe("isEarnMovementQueryActive", () => {
  it("counts any filter", () => {
    expect(isEarnMovementQueryActive(query())).toBe(false);
    expect(isEarnMovementQueryActive(query({ wallet: undefined }))).toBe(false);
    expect(isEarnMovementQueryActive(query({ wallet: TREASURY }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ kind: "earn.deposit" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ word: "expired" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ strategyId: "strategy" }))).toBe(true);
  });
});

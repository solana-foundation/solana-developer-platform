import {
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_RESTING_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TERMINAL_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS,
  PAYMENT_SUBSCRIPTION_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_RESTING_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_TERMINAL_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_RESTING_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TERMINAL_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TRANSITIONS,
  PAYMENT_SUBSCRIPTION_RESTING_STATUSES,
  PAYMENT_SUBSCRIPTION_STATUSES,
  PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES,
  PAYMENT_SUBSCRIPTION_TRANSITIONS,
  paymentSubscriptionCollectionAttemptSourcesOf,
  paymentSubscriptionPlanSourcesOf,
  paymentSubscriptionPreparedTransactionSourcesOf,
  paymentSubscriptionSourcesOf,
} from "@sdp/types/payments";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRON_DEFINITIONS } from "@/cron/runner";
import { env } from "@/test/helpers/env";

/**
 * Each subscription lifecycle's status tuple, transition table and in-flight map in
 * `@sdp/types` against the status CHECK on its table (0269 and 0266): the three agree, terminal
 * statuses allow no moves, an in-flight status always has a way out, and every other status is
 * named as one that rests until an API call or the chain moves it.
 */
const LIFECYCLES = [
  {
    table: "payment_subscription_plans",
    statuses: PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
    transitions: PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS,
    inFlight: PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES,
    terminal: PAYMENT_SUBSCRIPTION_PLAN_TERMINAL_STATUSES,
    resting: PAYMENT_SUBSCRIPTION_PLAN_RESTING_STATUSES,
    sourcesByTarget: PAYMENT_SUBSCRIPTION_PLAN_STATUSES.map(
      (target) => [target, paymentSubscriptionPlanSourcesOf(target)] as const
    ),
  },
  {
    table: "payment_subscription_prepared_transactions",
    statuses: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES,
    transitions: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TRANSITIONS,
    inFlight: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES,
    terminal: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TERMINAL_STATUSES,
    resting: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_RESTING_STATUSES,
    sourcesByTarget: PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES.map(
      (target) => [target, paymentSubscriptionPreparedTransactionSourcesOf(target)] as const
    ),
  },
  {
    table: "payment_subscriptions",
    statuses: PAYMENT_SUBSCRIPTION_STATUSES,
    transitions: PAYMENT_SUBSCRIPTION_TRANSITIONS,
    inFlight: PAYMENT_SUBSCRIPTION_IN_FLIGHT_STATUSES,
    terminal: PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES,
    resting: PAYMENT_SUBSCRIPTION_RESTING_STATUSES,
    sourcesByTarget: PAYMENT_SUBSCRIPTION_STATUSES.map(
      (target) => [target, paymentSubscriptionSourcesOf(target)] as const
    ),
  },
  {
    table: "payment_subscription_collection_attempts",
    statuses: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
    transitions: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS,
    inFlight: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_IN_FLIGHT_STATUSES,
    terminal: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TERMINAL_STATUSES,
    resting: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_RESTING_STATUSES,
    sourcesByTarget: PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES.map(
      (target) => [target, paymentSubscriptionCollectionAttemptSourcesOf(target)] as const
    ),
  },
] as const;

let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

/** The values the table's status CHECK allows, read from the migrated schema. */
async function checkedStatuses(table: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string; definition: string }>(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = $1::regclass AND contype = 'c'`,
    [table]
  );
  // The one check over `status` alone: a list of values, with no other column in it.
  const matches = rows.filter((row) => /^CHECK \(\(status = ANY \(ARRAY\[/.test(row.definition));
  expect(matches, `${table} has one status check`).toHaveLength(1);
  return [...matches[0].definition.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]);
}

describe.each(LIFECYCLES)("$table lifecycle", (lifecycle) => {
  const table: Record<string, readonly string[]> = lifecycle.transitions;

  it("allows exactly the tuple's statuses in its CHECK", async () => {
    expect((await checkedStatuses(lifecycle.table)).sort()).toEqual([...lifecycle.statuses].sort());
  });

  it("lists every status once as a key and moves only to statuses in the tuple", () => {
    expect(Object.keys(table)).toEqual([...lifecycle.statuses]);
    for (const [from, targets] of Object.entries(table)) {
      for (const to of targets) {
        expect(lifecycle.statuses).toContain(to);
        // Rewriting the current status is not a move.
        expect(to).not.toBe(from);
      }
    }
  });

  it("allows no move out of a terminal status", () => {
    for (const status of lifecycle.terminal) expect(table[status]).toEqual([]);
    const ended = Object.entries(table).filter(([, targets]) => targets.length === 0);
    expect(ended.map(([status]) => status).sort()).toEqual([...lifecycle.terminal].sort());
  });

  it("names only registered cron jobs as an in-flight status's owners", () => {
    const registered = CRON_DEFINITIONS.map((definition) => definition.name);
    const inFlight: Record<string, { owners: readonly string[] }> = lifecycle.inFlight;
    for (const [status, owner] of Object.entries(inFlight)) {
      for (const name of owner.owners) {
        expect(registered, `${lifecycle.table}.${status} owner ${name}`).toContain(name);
      }
    }
  });

  it("gives every in-flight status a way out, an owner and a timeout", () => {
    const inFlight: Record<string, { owners: readonly string[]; staleAfterMs: number }> =
      lifecycle.inFlight;
    for (const [status, owner] of Object.entries(inFlight)) {
      expect(lifecycle.terminal).not.toContain(status);
      expect(table[status]?.length).toBeGreaterThan(0);
      expect(owner.owners.length).toBeGreaterThan(0);
      expect(owner.staleAfterMs).toBeGreaterThan(0);
    }
  });

  it("names every status not terminal as in flight or resting, never both", () => {
    const inFlight = Object.keys(lifecycle.inFlight);
    const resting: readonly string[] = lifecycle.resting;
    for (const status of resting) {
      expect(inFlight).not.toContain(status);
      expect(lifecycle.terminal).not.toContain(status);
    }
    const terminal: readonly string[] = lifecycle.terminal;
    const open = lifecycle.statuses.filter((status) => !terminal.includes(status));
    expect([...inFlight, ...resting].sort()).toEqual([...open].sort());
  });

  it("derives each target's sources from the table", () => {
    const sourcesByTarget: readonly (readonly [string, readonly string[]])[] =
      lifecycle.sourcesByTarget;
    for (const [target, sources] of sourcesByTarget) {
      const expected = lifecycle.statuses.filter((from) => table[from].includes(target));
      expect(sources).toEqual(expected);
    }
  });
});

describe("subscription lifecycle subsets", () => {
  it("archives a plan only from a status no job holds", () => {
    expect(paymentSubscriptionPlanSourcesOf("archived")).toEqual(["draft", "active"]);
    for (const status of Object.keys(PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES)) {
      expect(paymentSubscriptionPlanSourcesOf("archived")).not.toContain(status);
    }
  });

  it("covers the live build index with the live statuses", async () => {
    const { rows } = await client.query<{ definition: string }>(
      `SELECT pg_get_indexdef(indexrelid) AS definition
         FROM pg_index
        WHERE indexrelid = 'idx_payment_subscription_prepared_transactions_live'::regclass`
    );
    const [index] = rows;
    if (index === undefined) throw new Error("The live build index is missing");
    const live = [...index.definition.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]);
    expect(live.sort()).toEqual(
      [...PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES].sort()
    );
  });
});

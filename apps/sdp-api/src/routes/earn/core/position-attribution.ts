import {
  compareDecimalAmounts as compare,
  prorateDecimalAmount,
  roundDecimalAmount,
  sumSignedDecimalAmounts,
} from "@sdp/payments/decimal";
import type { EarnPositionAttribution } from "@sdp/types/earn-core";
import { assertNever } from "@sdp/types/payments";
import { normalizeNullableStoredTimestamp, parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import {
  type PositionAccountingEvent,
  type PositionObservation,
  positionAccountingEventSchema,
} from "@/db/repositories/earn-movements.repository";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";

// Carry more precision than either mint. Use the wide decimal accumulator
// during replay so a u64 balance with guard digits fits. Round the SDP
// value to the nearest mint unit, then subtract it from the rounded total.
const ALLOCATION_SCALE = 36;
const reportUnits = (value: string) => roundDecimalAmount(value, 18);
function add(left: string, right: string) {
  const sum = sumSignedDecimalAmounts([left, right]);
  if (sum === undefined) throw new Error("Invalid Earn inventory");
  return sum;
}
const subtract = (left: string, right: string) => add(left, `-${right}`);

type Pool = { total: string; sdp: string };
type Period = { deposits: string; payouts: string; startedAt: string | null; known: boolean };

function emptyPeriod(): Period {
  return { deposits: "0", payouts: "0", startedAt: null, known: true };
}

// Keep fractional ownership through partial burns. The reported external
// balance is the difference after rounding the SDP share.
function portion(value: string, pool: Pool): string {
  if (compare(pool.sdp, "0") === 0) return "0";
  if (compare(pool.sdp, pool.total) === 0) return value;
  const result = prorateDecimalAmount(value, pool.sdp, pool.total, ALLOCATION_SCALE);
  if (result === undefined) throw new Error("Invalid Earn allocation");
  return result;
}

function remove(pool: Pool, units: string): Pool | null {
  if (compare(units, pool.total) > 0) return null;
  const sdp = portion(units, pool);
  pool.total = subtract(pool.total, units);
  pool.sdp = subtract(pool.sdp, sdp);
  return { total: units, sdp };
}

function credit(pool: Pool, amount: string, sdp: string) {
  pool.total = add(pool.total, amount);
  pool.sdp = add(pool.sdp, sdp);
}

// The repository validates stored events once. Timeline variants extend
// those schemas without parsing the same receipts again during replay.
const [movement, request, balance] = positionAccountingEventSchema.options;
const receipt = z.discriminatedUnion("kind", [movement, request]);
const close = z.object({
  kind: z.literal("close"),
  id: z.string(),
  slot: request.shape.closingSlot,
  request,
});
const slotted = z.discriminatedUnion("kind", [...receipt.options, close]);
const timedEvent = z.discriminatedUnion("kind", [...positionAccountingEventSchema.options, close]);
const timelineStep = z.discriminatedUnion("kind", [
  movement,
  request,
  balance.extend({ canRestart: z.boolean() }),
  close,
  z.object({ kind: z.literal("batch"), events: z.array(slotted) }),
]);
type Request = z.infer<typeof request>;
type ReceiptEvent = z.infer<typeof receipt>;
type Close = z.infer<typeof close>;
type TimedEvent = z.infer<typeof timedEvent>;
type Step = z.infer<typeof timelineStep>;

function follows(previous: ReceiptEvent, next: ReceiptEvent) {
  if (previous.before === null || previous.shares === null || next.before === null) return false;
  if (previous.kind !== "deposit" && compare(previous.before, previous.shares) < 0) return false;
  const after =
    previous.kind === "deposit"
      ? add(previous.before, previous.shares)
      : subtract(previous.before, previous.shares);
  return compare(after, next.before) === 0;
}

/** Pure additions commute, as do proportional burns. Mixed receipts need
 * a proven balance chain because a deposit can start a new period. */
function orderSameSlot(events: ReceiptEvent[], startingShares: string) {
  if (events.length < 2) return events;
  const deposits = events.every((event) => event.kind === "deposit");
  const exits = events.every((event) => event.kind !== "deposit");
  if ((deposits || exits) && events.every((event) => event.before === null)) return events;
  // A recovery spends a different mint. Its balance cannot order share receipts.
  if (
    events.some((event) => event.before === null || event.shares === null || event.shares === "0")
  )
    return null;
  if (deposits || exits) {
    events.sort((a, b) => {
      if (a.before === null || b.before === null) return 0;
      return deposits ? compare(a.before, b.before) : compare(b.before, a.before);
    });
    return events.every((event, index) => index === 0 || follows(events[index - 1], event))
      ? events
      : null;
  }
  const [first, second] = events;
  if (events.length !== 2 || !first || !second) return null;
  const forward = follows(first, second);
  const reverse = follows(second, first);
  if (forward && reverse) {
    // Equal and opposite transfers form a cycle. The prior balance
    // determines which receipt can begin it.
    if (first.before !== null && compare(first.before, startingShares) === 0) return events;
    if (second.before !== null && compare(second.before, startingShares) === 0)
      return [second, first];
    return null;
  }
  if (!forward && !reverse) return null;
  return forward ? events : [second, first];
}

function chronologicalSteps(events: readonly PositionAccountingEvent[]) {
  const timed: { atMs: number; step: TimedEvent }[] = [];
  for (const event of events) {
    if (!event.at) return null;
    const atMs = parseStoredTimestamp(event.at);
    if (!Number.isFinite(atMs)) return null;
    timed.push({ atMs, step: event });
    if ("closedAt" in event) {
      if (!event.closedAt) return null;
      const closedAtMs = parseStoredTimestamp(event.closedAt);
      if (!Number.isFinite(closedAtMs)) return null;
      // Provider close times can be rounded to whole seconds.
      timed.push({
        atMs: Math.max(atMs, closedAtMs),
        step: { kind: "close", id: event.id, slot: event.closingSlot, request: event },
      });
    }
  }
  // Deterministic ties for legacy timestamps with millisecond precision.
  const priority = {
    balance: 0,
    deposit: 1,
    withdrawal: 2,
    fulfilled: 2,
    cancelled: 2,
    close: 3,
  } as const satisfies Record<TimedEvent["kind"], number>;
  timed.sort(
    (a, b) =>
      a.atMs - b.atMs ||
      priority[a.step.kind] - priority[b.step.kind] ||
      a.step.id.localeCompare(b.step.id)
  );
  return timed.map(({ step }) => step);
}

function receiptBatches(steps: readonly TimedEvent[]) {
  const bySlot = new Map<
    bigint,
    { slot: bigint; lastIndex: number; events: z.infer<typeof slotted>[] }
  >();
  for (const [index, step] of steps.entries()) {
    if (!("slot" in step) || step.slot == null) continue;
    const slot = BigInt(step.slot);
    const batch = bySlot.get(slot);
    if (batch) {
      batch.events.push(step);
      batch.lastIndex = index;
    } else {
      bySlot.set(slot, { slot, lastIndex: index, events: [step] });
    }
  }
  return [...bySlot.values()].sort((a, b) => (a.slot < b.slot ? -1 : 1));
}

/** Keep a slot together until all its receipts and every earlier slot have
 * been encountered. A bank bounds the slots it could have observed. */
export function positionTimeline(events: readonly PositionAccountingEvent[]) {
  const steps = chronologicalSteps(events);
  if (!steps) return null;
  const batches = receiptBatches(steps);
  const banks = steps.flatMap((step) => (step.kind === "balance" ? [BigInt(step.newestSlot)] : []));
  const ordered: Step[] = [];
  const pendingCloses = new Map<string, Close>();
  const reserved = new Set<string>();
  let next = 0;
  function appendReceipts(index: number, limit: bigint | undefined) {
    while (next < batches.length) {
      const batch = batches[next];
      if (batch.lastIndex > index || (limit !== undefined && batch.slot > limit)) break;
      next++;
      ordered.push({ kind: "batch", events: batch.events });
      for (const event of batch.events) {
        if (event.kind === "close") {
          reserved.delete(event.id);
          continue;
        }
        if (!("closedAt" in event)) continue;
        // A displaced request still has to reserve its units before closing.
        const close = pendingCloses.get(event.id);
        if (close) ordered.push(close);
        else reserved.add(event.id);
      }
    }
  }

  let bank = 0;
  for (const [index, step] of steps.entries()) {
    if ("slot" in step && step.slot != null) {
      appendReceipts(index, banks[bank]);
      continue;
    }
    switch (step.kind) {
      case "balance": {
        // Track escrow even if earlier inventory cannot be reconstructed.
        const canRestart =
          reserved.size === 0 &&
          compare(step.shares, "0") === 0 &&
          compare(step.intermediateAmount, "0") === 0;
        ordered.push({ ...step, canRestart });
        bank++;
        appendReceipts(index, banks[bank]);
        break;
      }
      case "close":
        if (reserved.delete(step.id)) ordered.push(step);
        else pendingCloses.set(step.id, step);
        break;
      case "cancelled":
      case "fulfilled":
        reserved.add(step.id);
        ordered.push(step);
        break;
      case "deposit":
      case "withdrawal":
        ordered.push(step);
        break;
      default:
        return assertNever(step);
    }
  }
  return ordered;
}

export interface ReplayedPosition {
  period: Period;
  unitsChanged: boolean;
  attribution?: EarnPositionAttribution;
  observation?: Omit<PositionObservation, "positionId">;
}

/**
 * A physical holding has two independent inventories. Only a verified deposit
 * or conversion creates SDP units. A balance increase has no acquisition cost
 * in the SDP book. A decrease with no proceeds has no defensible exit price.
 */
class HoldingLedger {
  readonly shares: Pool = { total: "0", sdp: "0" };
  readonly intermediate: Pool = { total: "0", sdp: "0" };
  private readonly reserved = new Map<string, { units: Pool; request: Request }>();
  private mint: string | null = null;
  // A first surplus seen after an exit without a pre-balance could have
  // arrived on either side of the exit. Those histories have different PnL.
  readonly unconfirmedExits = new Set<Pool>();
  ambiguous = false;
  period = emptyPeriod();
  readonly lifetime = emptyPeriod();

  private empty() {
    return this.shares.total === "0" && this.intermediate.total === "0" && !this.reserved.size;
  }

  hasExposure() {
    return (
      this.shares.sdp !== "0" ||
      this.intermediate.sdp !== "0" ||
      [...this.reserved.values()].some(({ units }) => units.sdp !== "0")
    );
  }

  private markAmbiguous() {
    this.ambiguous = true;
    this.period.known = false;
    this.lifetime.known = false;
  }

  private observe(pool: Pool, units: string) {
    const change = compare(units, pool.total);
    if (this.unconfirmedExits.delete(pool) && change > 0) this.markAmbiguous();
    if (change < 0) {
      if (pool.sdp !== "0") {
        this.period.known = false;
        this.lifetime.known = false;
      }
      remove(pool, subtract(pool.total, units));
    } else {
      pool.total = units;
    }
  }

  balance(units: string, asset: string | null, amount: string) {
    if (asset && this.mint && asset !== this.mint) return false;
    if (asset) this.mint = asset;
    this.observe(this.shares, units);
    this.observe(this.intermediate, amount);
    // A confirmed empty holding ends the ambiguity even if external shares
    // arrive before the next receipt. The old proceeds remain unknown.
    if (this.empty()) this.ambiguous = false;
    return true;
  }

  private payout(units: Pool, amount: string | null) {
    if (amount === null) return false;
    const proceeds = portion(amount, units);
    this.period.payouts = add(this.period.payouts, proceeds);
    this.lifetime.payouts = add(this.lifetime.payouts, proceeds);
    return true;
  }

  private unobservedBurn(pool: Pool, amount: string) {
    this.unconfirmedExits.add(pool);
    // The receipt proves at least this many units were present, but
    // not how much arrived outside SDP. Wait for a confirmed zero.
    if (compare(amount, pool.total) > 0) {
      this.markAmbiguous();
      pool.total = amount;
    }
  }

  private direct(
    event: Extract<PositionAccountingEvent, { kind: "deposit" | "withdrawal" }>,
    allowMissingShares: boolean
  ) {
    if (event.amount === null) return false;
    if (event.before !== null) {
      this.observe(this.shares, event.before);
      if (this.empty()) this.ambiguous = false;
    }
    if (event.kind === "withdrawal") {
      if (event.shares === null) return false;
      if (event.before === null) this.unobservedBurn(this.shares, event.shares);
      const burned = remove(this.shares, event.shares);
      return burned !== null && this.payout(burned, event.amount);
    }
    if (!this.hasExposure() && !this.ambiguous) {
      this.period = { ...emptyPeriod(), startedAt: normalizeNullableStoredTimestamp(event.at) };
    } else if (
      this.shares.sdp === "0" &&
      this.intermediate.sdp === "0" &&
      ![...this.reserved.values()].some(
        ({ units, request }) =>
          units.sdp !== "0" &&
          (request.kind === "cancelled" ||
            (event.slot != null &&
              request.closingSlot != null &&
              BigInt(event.slot) < BigInt(request.closingSlot)))
      )
    ) {
      // Only escrow could join these periods. Without both receipt slots,
      // intent creation cannot establish that the deposit preceded payout.
      this.period.known = false;
    }
    this.period.deposits = add(this.period.deposits, event.amount);
    this.lifetime.deposits = add(this.lifetime.deposits, event.amount);
    // While the last deposit waits for its share receipt only the debit
    // is known. No subsequent event can use those missing units.
    if (event.shares === null) return allowMissingShares;
    credit(this.shares, event.shares, event.shares);
    return true;
  }

  private reserve(event: Request) {
    // Freeze ownership at request creation. A later deposit cannot dilute a
    // payout that is waiting on a solver or operator.
    if (event.intermediateMint) {
      if (!event.intermediateAmount || (this.mint && this.mint !== event.intermediateMint))
        return false;
      this.mint = event.intermediateMint;
    }
    let locked: Pool | null;
    if (compare(event.shares, "0") > 0) {
      if (event.before !== null) this.observe(this.shares, event.before);
      else if (
        event.kind === "fulfilled" ||
        event.intermediateMint ||
        compare(event.shares, this.shares.total) > 0
      )
        this.unobservedBurn(this.shares, event.shares);
      locked = remove(this.shares, event.shares);
    } else {
      // Recovery spends intermediate units directly. When none were ours,
      // even the entire proceeds of an outside-only recovery belong outside.
      if (!event.intermediateMint || !event.intermediateAmount) return false;
      if (event.before !== null) this.observe(this.intermediate, event.before);
      else if (this.intermediate.sdp === "0") {
        if (compare(event.intermediateAmount, this.intermediate.total) > 0)
          this.intermediate.total = event.intermediateAmount;
      } else if (
        event.kind === "fulfilled" ||
        compare(event.intermediateAmount, this.intermediate.total) > 0
      ) {
        this.unobservedBurn(this.intermediate, event.intermediateAmount);
      }
      locked = remove(this.intermediate, event.intermediateAmount);
    }
    if (!locked) return false;
    this.reserved.set(event.id, { units: locked, request: event });
    return true;
  }

  private close(request: Request) {
    const locked = this.reserved.get(request.id)?.units;
    if (!locked) return false;
    this.reserved.delete(request.id);
    if (request.kind === "fulfilled") return this.payout(locked, request.amount);
    if (request.intermediateMint && request.intermediateAmount) {
      // A par cancellation returns wYLDS, never PRIME. Cancelling a retry
      // restores the same inventory with its original ownership.
      credit(
        this.intermediate,
        request.intermediateAmount,
        portion(request.intermediateAmount, locked)
      );
    } else {
      credit(this.shares, locked.total, locked.sdp);
    }
    return true;
  }

  applyStep(step: Step, allowMissingLastShares: boolean) {
    if (step.kind !== "batch") return this.apply(step, allowMissingLastShares);
    const closes = step.events.filter((event) => event.kind === "close");
    const receipts = step.events.filter((event) => event.kind !== "close");
    // A request must precede its own close. Other receipts in that slot
    // have no transaction index to order them against the payout or return.
    if (
      closes.length &&
      receipts.some(
        (event) => !("closedAt" in event) || !closes.some((item) => item.id === event.id)
      )
    )
      return false;
    const batch = orderSameSlot(receipts, this.shares.total);
    if (!batch) return false;
    return (
      batch.every((event, index) =>
        this.apply(event, allowMissingLastShares && index === batch.length - 1)
      ) && closes.every((event) => this.close(event.request))
    );
  }

  private apply(event: TimedEvent, allowMissingShares: boolean) {
    switch (event.kind) {
      case "balance":
        return this.balance(event.shares, event.intermediateMint, event.intermediateAmount);
      case "deposit":
      case "withdrawal":
        return this.direct(event, allowMissingShares);
      case "fulfilled":
      case "cancelled":
        return this.reserve(event);
      case "close":
        return this.close(event.request);
      default:
        return assertNever(event);
    }
  }
}

function replayLedger(events: readonly PositionAccountingEvent[], allowMissingLastShares: boolean) {
  const steps = positionTimeline(events);
  if (!steps) return null;
  let ledger: HoldingLedger | null = new HoldingLedger();
  for (const step of steps) {
    if (!ledger) {
      if (step.kind === "balance" && step.canRestart) {
        ledger = new HoldingLedger();
        ledger.lifetime.known = false;
      }
      continue;
    }
    if (!ledger.applyStep(step, allowMissingLastShares && step === steps.at(-1))) ledger = null;
  }
  return ledger;
}

/** An unverifiable sibling cannot grant this claim exclusive ownership.
 * Only units still attributed to SDP matter, including returned intermediate units. */
function hasSiblingExposure(events: readonly PositionAccountingEvent[]): boolean {
  const ledger = replayLedger(events, false);
  return ledger === null || ledger.ambiguous || ledger.hasExposure();
}

/** A receipt pre-balance and a saved nonzero balance both describe the
 * physical holding. Either can prove a loss before a sibling exited. Only
 * value the remaining claim alone if combined replay explains its units. */
export function requiresSharedReplay(
  own: readonly PositionAccountingEvent[],
  siblings: readonly PositionAccountingEvent[][]
): boolean {
  if (!siblings.length) return false;
  if (siblings.some(hasSiblingExposure)) return true;
  const history = [...own, ...siblings.flat()];
  if (
    !history.some((event) =>
      event.kind === "balance"
        ? compare(event.shares, "0") > 0 || compare(event.intermediateAmount, "0") > 0
        : event.before !== null
    )
  )
    return false;

  const combined = replayLedger(history, false);
  if (!combined || combined.ambiguous || !combined.period.known) return true;
  const individual = replayLedger(own, false);
  return (
    !individual ||
    compare(individual.shares.sdp, combined.shares.sdp) !== 0 ||
    compare(individual.intermediate.sdp, combined.intermediate.sdp) !== 0
  );
}

export function replayPosition(
  events: readonly PositionAccountingEvent[],
  live: HydratedVaultPositionValue | undefined,
  tokenDecimals: number
): ReplayedPosition | null {
  const ledger = replayLedger(events, !live);
  if (!ledger) {
    // Persist the first provable empty boundary even if earlier receipts
    // cannot be ordered. The route accepts only a versioned observation.
    if (
      !live ||
      compare(live.shares, "0") !== 0 ||
      (live.parIntermediate && compare(live.parIntermediate.amount, "0") !== 0)
    )
      return null;
    return {
      period: { ...emptyPeriod(), known: false },
      unitsChanged: true,
      observation: {
        shares: live.shares,
        intermediateMint: live.parIntermediate?.mint ?? null,
        intermediateAmount: "0",
      },
    };
  }
  const { period, lifetime, shares, intermediate } = ledger;
  if (period.startedAt === null) return null;
  // Preserve fractional ownership through replay. At the wire boundary,
  // round monetary amounts once to the deposit mint's smallest unit.
  const report = (amount: string) => roundDecimalAmount(amount, tokenDecimals);
  period.deposits = report(period.deposits);
  period.payouts = report(period.payouts);
  if (!live) return { period, unitsChanged: false };
  // The missing shares may sit in an account this read did not count, so it proves no outflow.
  if (live.coverage === "associated_account_only" && compare(live.shares, shares.total) < 0)
    return null;
  const residual = live.parIntermediate;
  const amount = residual?.amount ?? "0";
  // Save one matching post-exit observation when a pre-balance was absent.
  // This lets us distinguish a later inflow from a previously unseen one.
  const unitsChanged =
    compare(live.shares, shares.total) !== 0 || compare(amount, intermediate.total) !== 0;
  const confirmingExit = ledger.unconfirmedExits.size > 0;
  if (!ledger.balance(live.shares, residual?.mint ?? null, amount)) return null;
  const observation =
    unitsChanged || confirmingExit
      ? {
          shares: live.shares,
          intermediateMint: residual?.mint ?? null,
          intermediateAmount: amount,
        }
      : undefined;
  // Persist ambiguous balances as evidence. A later match to the original
  // ledger total cannot undo an unexplained change in inventory.
  if (!period.known || live.tokenValue === undefined) return { period, unitsChanged, observation };

  const shareValue = portion(live.tokenValue, shares);
  const intermediateValue = portion(residual?.tokenValue ?? "0", intermediate);
  const sdpTokenValue = report(add(shareValue, intermediateValue));
  const sdpShares = reportUnits(shares.sdp);
  const sdpIntermediateAmount = reportUnits(intermediate.sdp);
  return {
    period,
    unitsChanged,
    observation,
    attribution: {
      sdpShares,
      externalShares: subtract(shares.total, sdpShares),
      sdpIntermediateAmount,
      externalIntermediateAmount: subtract(intermediate.total, sdpIntermediateAmount),
      sdpTokenValue,
      externalTokenValue: subtract(
        report(add(live.tokenValue, residual?.tokenValue ?? "0")),
        sdpTokenValue
      ),
      lifetimeEarned: lifetime.known
        ? subtract(add(report(lifetime.payouts), sdpTokenValue), report(lifetime.deposits))
        : null,
    },
  };
}

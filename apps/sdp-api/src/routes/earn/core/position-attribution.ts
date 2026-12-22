import {
  compareDecimalAmounts as compare,
  prorateDecimalAmount,
  roundDecimalAmount,
  sumSignedDecimalAmounts,
} from "@sdp/payments/decimal";
import type { EarnPositionAttribution } from "@sdp/types/earn-core";
import { assertNever } from "@sdp/types/payments";
import type {
  PositionAccountingEvent,
  PositionObservation,
} from "@/db/repositories/earn-movements.repository";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";

// Carry more precision than either mint. Use the wide decimal accumulator
// during replay so a u64 balance with guard digits fits. Round only at the
// API boundary, then give any remainder to the external inventory.
const ALLOCATION_SCALE = 36;
const report = (value: string) => roundDecimalAmount(value, 18);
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

// Keep fractional ownership through partial burns. Always give the remainder
// to the external side, including when an indivisible unit is split.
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

type Request = Extract<PositionAccountingEvent, { kind: "fulfilled" | "cancelled" }>;
type Close = { kind: "close"; at: string; id: string; request: Request };

type ReceiptEvent = Exclude<PositionAccountingEvent, { kind: "balance" }>;

/** Within one slot we can only prove the order of consecutive deposits. */
function compatibleDeposits(prior: ReceiptEvent | undefined, next: ReceiptEvent) {
  if (prior?.kind !== "deposit" || next.kind !== "deposit") return false;
  // Plain additions commute. Otherwise require a continuous sequence of balances.
  if (prior.before === null && next.before === null) return true;
  return (
    prior.before !== null &&
    prior.shares !== null &&
    next.before !== null &&
    compare(add(prior.before, prior.shares), next.before) === 0
  );
}

function timeline(events: readonly PositionAccountingEvent[]) {
  const steps: (PositionAccountingEvent | Close)[] = [];
  for (const event of events) {
    steps.push(event);
    if ("closedAt" in event)
      // Provider close times can be rounded to whole seconds.
      steps.push({
        kind: "close",
        at: Date.parse(event.closedAt) < Date.parse(event.at) ? event.at : event.closedAt,
        id: event.id,
        request: event,
      });
  }
  // Deterministic ties for legacy timestamps with millisecond precision.
  const priority = {
    balance: 0,
    deposit: 1,
    withdrawal: 2,
    fulfilled: 2,
    cancelled: 2,
    close: 3,
  } as const satisfies Record<PositionAccountingEvent["kind"] | "close", number>;
  steps.sort(
    (a, b) =>
      Date.parse(a.at) - Date.parse(b.at) ||
      priority[a.kind] - priority[b.kind] ||
      a.id.localeCompare(b.id)
  );

  // A signed intent may wait while a later one lands. Sort receipts by
  // finalized slot between independent observations. Never compare a slot
  // with a timestamp or use a non-transitive mixed comparator.
  let previousSlot: bigint | undefined;
  for (let i = 0; i < steps.length; ) {
    const start = i;
    const batch = [];
    while (i < steps.length) {
      const event = steps[i];
      if (!("slot" in event) || event.slot == null) break;
      batch.push({ event, slot: BigInt(event.slot) });
      i++;
    }
    if (!batch.length) {
      i++;
      continue;
    }
    batch.sort((a, b) => {
      if (a.slot !== b.slot) return a.slot < b.slot ? -1 : 1;
      // For deposits in one slot the proven pre-balances establish order.
      if (a.event.before === null) return b.event.before === null ? 0 : 1;
      if (b.event.before === null) return -1;
      return compare(a.event.before, b.event.before);
    });
    for (const [index, { event, slot }] of batch.entries()) {
      if (previousSlot !== undefined && slot < previousSlot) return null;
      if (previousSlot === slot && !compatibleDeposits(batch[index - 1]?.event, event)) return null;
      steps[start + index] = event;
      previousSlot = slot;
    }
  }
  return steps;
}

export interface ReplayedPosition {
  period: Period;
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
  private readonly reserved = new Map<string, Pool>();
  private mint: string | null = null;
  // A first surplus seen after an exit without a pre-balance could have
  // arrived on either side of the exit. Those histories have different PnL.
  readonly unconfirmedExits = new Set<Pool>();
  ambiguous = false;
  period = emptyPeriod();
  readonly lifetime = emptyPeriod();

  private hasExposure() {
    return (
      this.shares.sdp !== "0" ||
      this.intermediate.sdp !== "0" ||
      [...this.reserved.values()].some((pool) => pool.sdp !== "0")
    );
  }

  private observe(pool: Pool, units: string) {
    const change = compare(units, pool.total);
    if (this.unconfirmedExits.delete(pool) && change > 0) {
      this.ambiguous = true;
      this.period.known = false;
      this.lifetime.known = false;
    }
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
    return true;
  }

  private payout(units: Pool, amount: string | null) {
    if (amount === null) return false;
    const proceeds = portion(amount, units);
    this.period.payouts = add(this.period.payouts, proceeds);
    this.lifetime.payouts = add(this.lifetime.payouts, proceeds);
    return true;
  }

  private direct(
    event: Extract<PositionAccountingEvent, { kind: "deposit" | "withdrawal" }>,
    allowMissingShares: boolean
  ) {
    if (event.amount === null) return false;
    if (event.before !== null) this.observe(this.shares, event.before);
    if (event.kind === "withdrawal") {
      if (event.shares === null) return false;
      if (event.before === null) this.unconfirmedExits.add(this.shares);
      const burned = remove(this.shares, event.shares);
      return burned !== null && this.payout(burned, event.amount);
    }
    const empty =
      this.shares.total === "0" && this.intermediate.total === "0" && !this.reserved.size;
    if (!this.hasExposure() && (!this.ambiguous || empty)) {
      this.ambiguous = false;
      this.period = { ...emptyPeriod(), startedAt: event.at };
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
      if (event.before === null && (event.kind === "fulfilled" || event.intermediateMint))
        this.unconfirmedExits.add(this.shares);
      locked = remove(this.shares, event.shares);
    } else {
      // Recovery spends intermediate units directly. When none were ours,
      // even the entire proceeds of an outside-only recovery belong outside.
      if (!event.intermediateMint || !event.intermediateAmount) return false;
      if (event.before !== null) this.observe(this.intermediate, event.before);
      if (compare(event.intermediateAmount, this.intermediate.total) > 0) {
        if (this.intermediate.sdp !== "0") return false;
        this.intermediate.total = event.intermediateAmount;
      }
      if (event.before === null && event.kind === "fulfilled" && this.intermediate.sdp !== "0")
        this.unconfirmedExits.add(this.intermediate);
      locked = remove(this.intermediate, event.intermediateAmount);
    }
    if (!locked) return false;
    this.reserved.set(event.id, locked);
    return true;
  }

  private close(request: Request) {
    const locked = this.reserved.get(request.id);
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

  apply(event: PositionAccountingEvent | Close, allowMissingShares: boolean) {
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

export function replayPosition(
  events: readonly PositionAccountingEvent[],
  live: HydratedVaultPositionValue | undefined
): ReplayedPosition | null {
  if (events.some((e) => !e.at || ("closedAt" in e && !e.closedAt))) return null;
  const ledger = new HoldingLedger();
  const steps = timeline(events);
  if (!steps) return null;
  for (const step of steps) {
    if (!ledger.apply(step, !live && step === steps.at(-1))) return null;
  }
  const { period, lifetime, shares, intermediate } = ledger;
  if (period.startedAt === null) return null;
  period.payouts = report(period.payouts);
  if (!live) return { period };
  const residual = live.parIntermediate;
  const amount = residual?.amount ?? "0";
  // Save one matching post-exit observation when a pre-balance was absent.
  // This lets us distinguish a later inflow from a previously unseen one.
  const changed =
    ledger.unconfirmedExits.size > 0 ||
    compare(live.shares, shares.total) !== 0 ||
    compare(amount, intermediate.total) !== 0;
  if (!ledger.balance(live.shares, residual?.mint ?? null, amount)) return null;
  const observation = changed
    ? {
        shares: live.shares,
        intermediateMint: residual?.mint ?? null,
        intermediateAmount: amount,
      }
    : undefined;
  // Persist ambiguous balances as evidence. A later match to the original
  // ledger total cannot undo an unexplained change in inventory.
  if (ledger.ambiguous || live.tokenValue === undefined) return { period, observation };

  const shareValue = portion(live.tokenValue, shares);
  const intermediateValue = portion(residual?.tokenValue ?? "0", intermediate);
  const sdpTokenValue = report(add(shareValue, intermediateValue));
  const sdpShares = report(shares.sdp);
  const sdpIntermediateAmount = report(intermediate.sdp);
  return {
    period,
    observation,
    attribution: {
      periodStartedAt: period.startedAt,
      sdpShares,
      externalShares: subtract(shares.total, sdpShares),
      sdpIntermediateAmount,
      externalIntermediateAmount: subtract(intermediate.total, sdpIntermediateAmount),
      sdpTokenValue,
      externalTokenValue: subtract(
        add(live.tokenValue, residual?.tokenValue ?? "0"),
        sdpTokenValue
      ),
      lifetimeEarned: lifetime.known
        ? subtract(add(report(lifetime.payouts), sdpTokenValue), lifetime.deposits)
        : null,
    },
  };
}

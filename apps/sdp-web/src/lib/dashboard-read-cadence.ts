/**
 * How often an open dashboard page re-reads, by what the data is. A page picks one of these;
 * it never writes its own number.
 *
 * Lists re-read when their page is returned to, on focus and after a write, never on a timer.
 */

/** Balances, holdings and the activity beside them: what someone watching money expects to move. */
export const MONEY_REFRESH_MS = 20_000;

/** One payment, request or operation being watched until it settles. */
export const WATCH_REFRESH_MS = 15_000;

/**
 * When the Get test funds dialog re-reads the wallet's balances after a request SDP could not
 * wait on: an issuer sends on its own schedule, usually within a minute. Bounded, so an issuer
 * that never delivers stops it.
 */
export const BALANCE_WATCH_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

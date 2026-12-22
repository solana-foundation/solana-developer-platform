import { vi } from "vitest";

/**
 * Fakes the date and timeouts while real time still passes, so waits settle. Animation frames and
 * intervals stay real: jsdom drives its frames with `setInterval`, and a frame left on a fake one
 * at teardown stops every later frame in the file, including the one Base UI opens a select on.
 * Undo with `vi.useRealTimers()`.
 */
export function startFakeClock(): void {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date", "setTimeout", "clearTimeout"] });
}

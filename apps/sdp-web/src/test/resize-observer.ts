import { vi } from "vitest";

/** A ResizeObserver that never reports: jsdom ships none, and `HeightReveal` measures with one. */
class NoopResizeObserver implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** Stubs `ResizeObserver` with one that never reports. Call it before the first render. */
export function stubResizeObserver(): void {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
}

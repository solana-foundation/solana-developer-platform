// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useClientNow } from "./use-client-now";

const NOW = Date.parse("2026-10-13T15:00:00Z");

function Probe() {
  const now = useClientNow(60_000);
  return <span>{now === null ? "none" : String(now)}</span>;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useClientNow", () => {
  it("renders no time on the server, so hydration has nothing to disagree with", () => {
    expect(renderToString(<Probe />)).toContain("none");
  });

  it("reads the browser's clock after mount and keeps counting", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { result } = renderHook(() => useClientNow(60_000));
    expect(result.current).toBe(NOW);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current).toBe(NOW + 60_000);
  });

  it("reads the clock before the first paint of a client-only mount, so nothing flashes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
    // Outside act, `flushSync` returns before passive effects run, so only a
    // layout effect can have put the time on screen by then.
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      flushSync(() => root.render(<Probe />));
      expect(container.textContent).toBe(String(NOW));
    } finally {
      flushSync(() => root.unmount());
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });
});

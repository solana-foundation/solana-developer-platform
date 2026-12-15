// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { formatCurrencyAmount } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { UsdCountUp, UsdTotal } from "./usd-count-up";

function figure(value: string | undefined) {
  return (
    <EnglishTestI18n>
      <UsdCountUp value={value} />
    </EnglishTestI18n>
  );
}

/** What a sighted reader sees: the moving digits while it counts, else the figure. */
function shown(container: HTMLElement): string {
  return (container.querySelector('[aria-hidden="true"]') ?? container).textContent ?? "";
}

function dollars(text: string): number {
  return Number(text.replace(/[$,]/g, ""));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  stubMatchMedia();
  setReducedMotion(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setReducedMotion(false);
});

describe("UsdCountUp", () => {
  it("counts up from zero once, never past the figure, then stands at each new one", () => {
    const { container, rerender } = render(figure("1250.5"));
    expect(shown(container)).toBe("$0.00");
    // Assistive tech hears the figure, once, from the start.
    expect(screen.getByText("$1,250.50")).toBeDefined();

    act(() => vi.advanceTimersByTime(400));
    const midway = dollars(shown(container));
    expect(midway).toBeGreaterThan(0);
    expect(midway).toBeLessThan(1250.5);

    act(() => vi.advanceTimersByTime(800));
    expect(container.textContent).toBe("$1,250.50");
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();

    // A later figure, a refresh's included, replaces it at once.
    rerender(figure("1300"));
    expect(container.textContent).toBe("$1,300.00");
    act(() => vi.advanceTimersByTime(100));
    expect(container.textContent).toBe("$1,300.00");
  });

  it("shows the figure at once under reduced motion", () => {
    setReducedMotion(true);
    const { container } = render(figure("1250.5"));
    expect(container.textContent).toBe("$1,250.50");
  });

  it("shows a figure that arrives after it mounted at once", () => {
    const { container, rerender } = render(figure(undefined));
    expect(container.textContent).toBe("—");
    rerender(figure("1250.5"));
    expect(container.textContent).toBe("$1,250.50");
  });

  it("formats a display total as its rows do, half cents included", () => {
    setReducedMotion(true);
    for (const total of [199.8793976, 1.005, 0.125]) {
      const { container } = render(
        <EnglishTestI18n>
          <UsdCountUp value={total} />
        </EnglishTestI18n>
      );
      expect(container.textContent).toBe(formatCurrencyAmount(total, "en"));
      cleanup();
    }
  });

  it("reads a missing display total as a dash", () => {
    const { container } = render(
      <EnglishTestI18n>
        <UsdCountUp value={null} />
      </EnglishTestI18n>
    );
    expect(container.textContent).toBe("—");
  });
});

describe("UsdTotal", () => {
  function total(pending: boolean) {
    return (
      <EnglishTestI18n>
        <UsdTotal value={1250.5} pending={pending} pendingLabel="Loading…" />
      </EnglishTestI18n>
    );
  }

  it("holds its place while a part is reading, then counts up whole", () => {
    const { container, rerender } = render(total(true));
    expect(container.querySelector(".sr-only")?.textContent).toBe("Loading…");
    expect(container.querySelector('[data-usd-total="pending"]')).not.toBeNull();

    // The figure mounts once the total is whole, so it counts from zero rather than jumping.
    rerender(total(false));
    expect(shown(container)).toBe("$0.00");
    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toBe("$1,250.50");
  });
});

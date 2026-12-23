// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { intersect, stubIntersectionObserver } from "@/test/visibility";
import { EnvironmentCard } from "./environment-card";

/** Longer than the card waits before it goes live on its own. */
const A_WHILE_MS = 10_000;

function renderCard() {
  render(<EnvironmentCard title="Integration" />, { wrapper: EnglishI18n });
}

function wait() {
  act(() => {
    vi.advanceTimersByTime(A_WHILE_MS);
  });
}

function pressed() {
  return screen.getByRole("button", { pressed: true }).textContent;
}

beforeEach(() => {
  stubMatchMedia();
  setReducedMotion(false);
  stubIntersectionObserver();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("EnvironmentCard", () => {
  it("waits in the sandbox until it is on screen, then goes live", () => {
    renderCard();
    wait();
    expect(pressed()).toBe("Sandbox");

    intersect(true);
    expect(pressed()).toBe("Sandbox");
    wait();
    expect(pressed()).toBe("Production");
    expect(screen.getByRole("article").dataset.environment).toBe("production");
  });

  it("stays on what the reader picked", () => {
    renderCard();
    intersect(true);
    fireEvent.click(screen.getByRole("button", { name: "Production" }));
    fireEvent.click(screen.getByRole("button", { name: "Sandbox" }));
    wait();
    expect(pressed()).toBe("Sandbox");
  });

  it("never switches by itself under reduced motion", () => {
    setReducedMotion(true);
    renderCard();
    intersect(true);
    wait();
    expect(pressed()).toBe("Sandbox");
  });
});

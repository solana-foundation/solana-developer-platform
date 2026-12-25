// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { intersect, stubIntersectionObserver } from "@/test/visibility";
import { useTurns } from "./use-turns";

const TURN_MS = 1000;

function Turns() {
  const ref = useRef<HTMLDivElement>(null);
  const { current, playing, pick } = useTurns(ref, { count: 3, turnMs: TURN_MS, threshold: 0.5 });
  return (
    <div ref={ref} data-testid="turns" data-current={current} data-playing={playing}>
      <button type="button" onClick={() => pick(2)}>
        Third
      </button>
    </div>
  );
}

const turns = () => screen.getByTestId("turns").dataset;

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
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

describe("useTurns", () => {
  it("moves on one item a turn while enough of the block shows, and starts over", () => {
    render(<Turns />);
    intersect(true, { intersectionRatio: 0.4 });
    wait(TURN_MS * 2);
    expect(turns()).toMatchObject({ current: "0", playing: "false" });

    intersect(true, { intersectionRatio: 0.5 });
    expect(turns().playing).toBe("true");
    const seen = [1, 2, 3].map(() => {
      wait(TURN_MS);
      return turns().current;
    });
    expect(seen).toEqual(["1", "2", "0"]);
  });

  it("waits off screen on the item it reached", () => {
    render(<Turns />);
    intersect(true);
    wait(TURN_MS);
    intersect(false);
    wait(TURN_MS * 5);
    expect(turns()).toMatchObject({ current: "1", playing: "false" });
  });

  it("keeps the item the reader picks", () => {
    render(<Turns />);
    intersect(true);
    act(() => screen.getByRole("button").click());
    wait(TURN_MS * 5);
    expect(turns()).toMatchObject({ current: "2", playing: "false" });
  });

  it("takes no turns under reduced motion, and still lets the reader pick", () => {
    setReducedMotion(true);
    render(<Turns />);
    intersect(true);
    wait(TURN_MS * 5);
    expect(turns()).toMatchObject({ current: "0", playing: "false" });

    act(() => screen.getByRole("button").click());
    expect(turns().current).toBe("2");
  });
});

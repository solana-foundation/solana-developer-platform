// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFullTurnSpin } from "./use-full-turn-spin";

function renderSpin(active: boolean) {
  return renderHook((props: { active: boolean }) => useFullTurnSpin(props.active), {
    initialProps: { active },
  });
}

describe("useFullTurnSpin", () => {
  it("turns on a press whose work never shows as active, and stops at the next completed turn", () => {
    const { result } = renderSpin(false);
    expect(result.current.turning).toBe(false);

    act(() => result.current.start());
    expect(result.current.turning).toBe(true);

    act(() => result.current.onAnimationIteration());
    expect(result.current.turning).toBe(false);
  });

  it("keeps turning past a completed turn while the work is active", () => {
    const { result, rerender } = renderSpin(false);
    rerender({ active: true });
    expect(result.current.turning).toBe(true);

    act(() => result.current.onAnimationIteration());
    expect(result.current.turning).toBe(true);
  });

  it("finishes the turn it is on after the work ends, then stops", () => {
    const { result, rerender } = renderSpin(true);
    rerender({ active: false });
    expect(result.current.turning).toBe(true);

    act(() => result.current.onAnimationIteration());
    expect(result.current.turning).toBe(false);
  });
});

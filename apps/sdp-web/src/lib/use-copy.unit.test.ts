// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCopy } from "./use-copy";

const writeText = vi.fn<() => Promise<undefined>>();

beforeEach(() => {
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("ends its Copied state once the delay passes", async () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useCopy(1000));
  await act(async () => result.current.copy("value"));
  expect(result.current.copied).toBe(true);
  expect(result.current.value).toBe("value");
  expect(writeText).toHaveBeenCalledExactlyOnceWith("value");

  act(() => vi.advanceTimersByTime(1000));
  expect(result.current.copied).toBe(false);
});

it("keeps a second copy's Copied state past the first copy's pending reset", async () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useCopy(1000));
  await act(async () => result.current.copy("first"));
  act(() => vi.advanceTimersByTime(900));
  await act(async () => result.current.copy("second"));

  // The first copy's reset falls due here; a stale timer must not end the
  // second copy's Copied state early.
  act(() => vi.advanceTimersByTime(900));
  expect(result.current.copied).toBe(true);
  expect(result.current.value).toBe("second");

  act(() => vi.advanceTimersByTime(100));
  expect(result.current.copied).toBe(false);
});

it("cancels the pending reset when the component unmounts", async () => {
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useCopy(1000));
  await act(async () => result.current.copy("value"));
  expect(result.current.copied).toBe(true);

  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

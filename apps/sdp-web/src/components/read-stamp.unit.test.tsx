// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-context";
import { EnglishI18n } from "@/test/i18n";
import { TabRowReadStamp, TabRowReadStampHold } from "./read-stamp";

const READ_AT = Date.parse("2026-12-04T12:00:00Z");

let slot: HTMLDivElement;

function inTabRow(children: ReactNode) {
  return (
    <EnglishI18n>
      <DashboardHeaderTabsTrailingContext.Provider value={slot}>
        {children}
      </DashboardHeaderTabsTrailingContext.Provider>
    </EnglishI18n>
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(READ_AT + 20_000);
  slot = document.createElement("div");
  document.body.append(slot);
});

afterEach(() => {
  cleanup();
  slot.remove();
  vi.useRealTimers();
});

describe("TabRowReadStamp", () => {
  it("says how long ago the read landed in the tab row, and keeps counting", () => {
    render(
      inTabRow(<TabRowReadStamp label="Refresh positions" onRefresh={vi.fn()} readAt={READ_AT} />)
    );
    const time = slot.querySelector("time");
    expect(time?.textContent).toBe("Just now");
    expect(time?.getAttribute("dateTime")).toBe("2026-12-04T12:00:00.000Z");

    act(() => vi.advanceTimersByTime(4 * 60_000));
    expect(slot.querySelector("time")?.textContent).toBe("4 min ago");
    act(() => vi.advanceTimersByTime(2 * 60 * 60_000));
    expect(slot.querySelector("time")?.textContent).toBe("2 h ago");
  });

  it("names the refresh by what it reads, shows no age before the first read, and spins while it runs", async () => {
    let settle: () => void = () => {};
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)));
    const view = render(
      inTabRow(
        <TabRowReadStamp label="Refresh positions" onRefresh={onRefresh} readAt={undefined} />
      )
    );
    expect(slot.querySelector("time")).toBeNull();

    const button = within(slot).getByRole("button", { name: "Refresh positions" });
    fireEvent.click(button);
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(button.getAttribute("aria-busy")).toBe("true");

    await act(async () => settle());
    expect(button.getAttribute("aria-busy")).not.toBe("true");
    view.rerender(
      inTabRow(<TabRowReadStamp label="Refresh positions" onRefresh={onRefresh} readAt={READ_AT} />)
    );
    expect(slot.querySelector("time")?.textContent).toBe("Just now");
  });

  it("holds the stamp's place in a route skeleton", () => {
    render(inTabRow(<TabRowReadStampHold />));
    expect(slot.childElementCount).toBe(1);
    expect(slot.querySelector("button")).toBeNull();
  });
});

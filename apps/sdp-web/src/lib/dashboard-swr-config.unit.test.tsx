// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import useSWR, { SWRConfig, type SWRConfiguration } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setVisibility } from "@/test/visibility";
import { DASHBOARD_SWR_CONFIG } from "./dashboard-swr-config";

const POLL_MS = 15_000;

interface StatusApi {
  up: boolean;
  answer: "open" | "paid";
  tookMs: number;
  startedAt: number;
  /** The second each request left at. */
  sent: number[];
}

/** What answers the one read every hook here shares. */
const api: StatusApi = { up: true, answer: "open", tookMs: 0, startedAt: 0, sent: [] };

async function readStatus(): Promise<string> {
  api.sent.push(Math.floor((Date.now() - api.startedAt) / 1_000));
  if (api.tookMs > 0) await new Promise((resolve) => setTimeout(resolve, api.tookMs));
  if (!api.up) throw new Error("API unavailable");
  return api.answer;
}

function Status(config: SWRConfiguration<string, Error>) {
  const { data, error } = useSWR<string, Error>("status", readStatus, config);
  return <output>{error ? error.message : data}</output>;
}

function dashboard(children: ReactNode, config: SWRConfiguration = {}) {
  return (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map(), ...config }}>
      {children}
    </SWRConfig>
  );
}

/** Lets time pass in steps no longer than the shortest wait, so React commits between reads. */
async function pass(seconds: number) {
  for (let second = 0; second < seconds; second += 1) {
    await act(() => vi.advanceTimersByTimeAsync(1_000));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(api, {
    up: true,
    answer: "open",
    tookMs: 0,
    startedAt: Date.now(),
    sent: [],
  } satisfies StatusApi);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DASHBOARD_SWR_CONFIG", () => {
  it("keeps a polled read going through an outage, further apart each time, then polls again", async () => {
    render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(1);
    api.up = false;
    await pass(249);
    expect(api.sent).toEqual([0, 15, 20, 30, 50, 90, 150, 210]);
    expect(screen.getByRole("status").textContent).toBe("API unavailable");

    api.up = true;
    await pass(50);
    expect(api.sent.slice(8)).toEqual([270, 285, 300]);
    expect(screen.getByRole("status").textContent).toBe("open");
  });

  it("gives a read that doesn't poll two retries", async () => {
    api.up = false;
    render(dashboard(<Status />));
    await pass(300);
    expect(api.sent).toHaveLength(3);
  });

  it("reads once a turn however many hooks poll the key", async () => {
    render(
      dashboard(
        <>
          <Status refreshInterval={POLL_MS} />
          <Status refreshInterval={POLL_MS} />
          <Status refreshInterval={POLL_MS} />
        </>
      )
    );
    await pass(1);
    api.up = false;
    await pass(149);
    api.up = true;
    await pass(90);
    expect(api.sent).toEqual([0, 15, 20, 30, 50, 90, 150, 210, 225, 240]);
  });

  it("starts the wait over when a focus read fails too", async () => {
    render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(1);
    api.up = false;
    await pass(24);
    window.dispatchEvent(new Event("focus"));
    await pass(20);
    expect(api.sent).toEqual([0, 15, 20, 25, 45]);
  });

  it("holds a retry while the tab is hidden and reads once when it returns", async () => {
    render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(1);
    api.up = false;
    await pass(15);
    setVisibility("hidden");
    api.up = true;
    await pass(104);
    expect(api.sent).toEqual([0, 15]);

    setVisibility("visible");
    await pass(1);
    expect(api.sent).toEqual([0, 15, 120]);
    expect(screen.getByRole("status").textContent).toBe("open");
  });

  it("recovers from a failure that landed in a hidden tab", async () => {
    // Hidden as soon as it opened, so the tab returns inside the focus read's throttle.
    setVisibility("hidden");
    api.up = false;
    render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(8);
    api.up = true;
    setVisibility("visible");
    await pass(1);
    expect(api.sent).toEqual([0, 8]);
    expect(screen.getByRole("status").textContent).toBe("open");
  });

  it("keeps a poll going when a hook that doesn't poll reads the key first", async () => {
    api.up = false;
    render(
      dashboard(
        <>
          <Status revalidateOnFocus={false} />
          <Status refreshInterval={POLL_MS} revalidateOnFocus={false} />
        </>
      )
    );
    await pass(300);
    api.up = true;
    await pass(60);
    for (const status of screen.getAllByRole("status")) expect(status.textContent).toBe("open");
  });

  it("follows an interval that stops the poll once the data is final", async () => {
    render(dashboard(<Status refreshInterval={(latest) => (latest === "paid" ? 0 : POLL_MS)} />));
    await pass(1);
    api.up = false;
    await pass(99);
    api.up = true;
    api.answer = "paid";
    await pass(200);
    expect(api.sent).toEqual([0, 15, 20, 30, 50, 90, 150]);
    expect(screen.getByRole("status").textContent).toBe("paid");
  });

  it("stops when the page closes and reads at once when it opens again", async () => {
    const view = render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(1);
    api.up = false;
    await pass(24);
    view.rerender(dashboard(null));
    await pass(275);
    expect(api.sent).toEqual([0, 15, 20]);

    api.up = true;
    view.rerender(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(15);
    expect(api.sent).toEqual([0, 15, 20, 300, 315]);
  });

  it("leaves no timer behind when the page closes while a retry is out", async () => {
    const view = render(dashboard(<Status refreshInterval={POLL_MS} />));
    await pass(1);
    api.up = false;
    await pass(15);
    api.tookMs = 3_000;
    await pass(5);
    expect(api.sent).toEqual([0, 15, 20]);
    view.rerender(dashboard(null));
    await pass(60);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tries again on a later turn after one that came during a pause", async () => {
    let paused = false;
    render(dashboard(<Status refreshInterval={POLL_MS} />, { isPaused: () => paused }));
    await pass(1);
    api.up = false;
    await pass(17);
    paused = true;
    await pass(4);
    paused = false;
    api.up = true;
    await pass(25);
    expect(api.sent).toEqual([0, 15, 25, 45]);
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { type ReactElement, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { DashboardSWRCache } from "@/test/swr";
import { useDashboardRead } from "./dashboard-read";
import { DashboardReadSeeds } from "./dashboard-read-seed";
import { type DashboardReadSeed, seedDashboardRead } from "./seed-dashboard-read";

const KEY = custodyQueryKeys.walletBalances({ walletId: "wallet_one" });

/** A browser read of `KEY`, showing what it holds and whether a read is in flight. */
function Held({ read }: { read: () => Promise<string> }) {
  const held = useDashboardRead(KEY, read, {});
  return (
    <>
      <p>{held.status === "ready" ? held.data : held.status}</p>
      {held.validating ? <p>reading</p> : null}
    </>
  );
}

/** A page whose server seeded `KEY` with `seeds`, with the browser's reader mounted or not. */
function Page({
  seeds,
  mounted,
  read,
}: {
  seeds: readonly DashboardReadSeed[];
  mounted: boolean;
  read: () => Promise<string>;
}) {
  return (
    <DashboardReadSeeds seeds={seeds}>
      <Suspense fallback={<p>waiting</p>}>{mounted ? <Held read={read} /> : null}</Suspense>
    </DashboardReadSeeds>
  );
}

const unanswered = () => new Promise<string>(() => {});
const serverSeeds = () => [seedDashboardRead(KEY, Promise.resolve("read by the server"))];

/** Mounts `page`, awaiting the seed its reader suspends on. */
async function mount(page: ReactElement) {
  const mounted = await act(async () => render(page, { wrapper: DashboardSWRCache }));
  return mounted.rerender;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("seedDashboardRead", () => {
  it("resolves a server read to its data and when it was read", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const [, read] = seedDashboardRead(KEY, Promise.resolve("read by the server"));

    await expect(read).resolves.toEqual({ data: "read by the server", readAt: 1_000 });
  });
});

describe("DashboardReadSeeds", () => {
  it("gives the mount that takes the seed the server's read, without reading the key again", async () => {
    const read = vi.fn(unanswered);
    await mount(<Page seeds={serverSeeds()} mounted read={read} />);

    expect(await screen.findByText("read by the server")).toBeTruthy();
    expect(screen.queryByText("reading")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("starts a later mount from the seed, and reads the key again from there", async () => {
    const read = vi.fn(unanswered);
    const seeds = serverSeeds();
    const rerender = await mount(<Page seeds={seeds} mounted read={read} />);
    await screen.findByText("read by the server");

    rerender(<Page seeds={seeds} mounted={false} read={read} />);
    rerender(<Page seeds={seeds} mounted read={read} />);

    expect(screen.getByText("read by the server")).toBeTruthy();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  });

  it.each<[string, () => Promise<string>, string]>([
    ["its data", () => Promise.resolve("read by the browser"), "read by the browser"],
    ["its failure", () => Promise.reject(new Error("browser read failed")), "error"],
  ])(
    "reads a key whose server read failed in the browser, once, showing %s",
    async (_outcome, answer, shown) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const read = vi.fn(answer);
      const seeds = [seedDashboardRead(KEY, Promise.reject(new Error("server read failed")))];

      await mount(<Page seeds={seeds} mounted read={read} />);

      expect(await screen.findByText(shown)).toBeTruthy();
      expect(read).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('"event":"sdp_web_seed_read_failed"')
      );
    }
  );
});

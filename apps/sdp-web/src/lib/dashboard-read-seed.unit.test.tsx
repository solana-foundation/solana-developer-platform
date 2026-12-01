// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { type ReactElement, Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { DashboardSWRCache } from "@/test/swr";
import { useDashboardRead } from "./dashboard-read";
import { DashboardReadSeeds } from "./dashboard-read-seed";
import { seedDashboardRead } from "./seed-dashboard-read";

const KEY = custodyQueryKeys.walletBalances({ walletId: "wallet_one" });

/** A browser read of `KEY`, showing what it holds. */
function Held({ read }: { read: () => Promise<string> }) {
  const held = useDashboardRead(KEY, read, {});
  return <p>{held.status === "ready" ? held.data : held.status}</p>;
}

/** A page whose server read `KEY` with `seed`, with the browser's reader mounted or not. */
function Page({
  seed,
  mounted,
  read,
}: {
  seed: () => Promise<string>;
  mounted: boolean;
  read: () => Promise<string>;
}) {
  return (
    <DashboardReadSeeds seeds={[seedDashboardRead(KEY, seed())]}>
      <Suspense fallback={<p>waiting</p>}>{mounted ? <Held read={read} /> : null}</Suspense>
    </DashboardReadSeeds>
  );
}

const unanswered = () => new Promise<string>(() => {});
const serverRead = () => Promise.resolve("read by the server");

/** Mounts `page`, awaiting the seed its reader suspends on. */
async function mount(page: ReactElement) {
  const mounted = await act(async () => render(page, { wrapper: DashboardSWRCache }));
  return mounted.rerender;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DashboardReadSeeds", () => {
  it("gives a reader of the seeded key the server's read", async () => {
    await mount(<Page seed={serverRead} mounted read={unanswered} />);

    expect(await screen.findByText("read by the server")).toBeTruthy();
  });

  it("keeps what the browser has read over an older seed on a later mount", async () => {
    const read = vi.fn(unanswered).mockResolvedValueOnce("read by the browser");
    const rerender = await mount(<Page seed={serverRead} mounted read={read} />);
    expect(await screen.findByText("read by the browser")).toBeTruthy();

    rerender(<Page seed={serverRead} mounted={false} read={read} />);
    rerender(<Page seed={serverRead} mounted read={read} />);

    expect(screen.getByText("read by the browser")).toBeTruthy();
  });

  it.each<[string, () => Promise<string>, string]>([
    ["its data", () => Promise.resolve("read by the browser"), "read by the browser"],
    ["its failure", () => Promise.reject(new Error("browser read failed")), "error"],
  ])(
    "leaves a key whose server read failed to the browser's own read, showing %s",
    async (_outcome, read, shown) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await mount(
        <Page seed={() => Promise.reject(new Error("server read failed"))} mounted read={read} />
      );

      expect(await screen.findByText(shown)).toBeTruthy();
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('"event":"sdp_web_seed_read_failed"')
      );
    }
  );
});

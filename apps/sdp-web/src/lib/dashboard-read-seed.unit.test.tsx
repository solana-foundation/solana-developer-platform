// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type ReactElement, Suspense } from "react";
import type { Arguments } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { DashboardSWRCache } from "@/test/swr";
import { useDashboardRead } from "./dashboard-read";
import { DashboardReadSeeds } from "./dashboard-read-seed";
import { type DashboardReadSeed, seedDashboardRead } from "./seed-dashboard-read";
import { useDropDashboardReads } from "./use-drop-dashboard-reads";

const KEY = custodyQueryKeys.walletBalances({ walletId: "wallet_one" });
const READERS = ["first", "second", "third"] as const;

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

/** A write in this session, dropping the reads `writes` names as a write's caller does. */
function Write({ writes }: { writes: (key: Arguments) => boolean }) {
  const drop = useDropDashboardReads();
  return (
    <button type="button" onClick={() => void drop(writes)}>
      Write
    </button>
  );
}

/**
 * A page whose server seeded `KEY` with `seeds`, with `readers` browser readers of the key
 * mounted, and a write to the keys `writes` names when it is passed.
 */
function Page({
  seeds,
  readers,
  read,
  writes,
}: {
  seeds: readonly DashboardReadSeed[];
  readers: number;
  read: () => Promise<string>;
  writes?: (key: Arguments) => boolean;
}) {
  return (
    <DashboardReadSeeds seeds={seeds}>
      {writes === undefined ? null : <Write writes={writes} />}
      <Suspense fallback={<p>waiting</p>}>
        {READERS.slice(0, readers).map((reader) => (
          <Held key={reader} read={read} />
        ))}
      </Suspense>
    </DashboardReadSeeds>
  );
}

/** A paged list of a wallet's rows, which keeps the previous page's rows while the next loads. */
function Paged({ walletId }: { walletId: string }) {
  const held = useDashboardRead(
    custodyQueryKeys.walletBalances({ walletId }),
    () => (walletId === "wallet_one" ? Promise.resolve("wallet one rows") : unanswered()),
    { keepPreviousData: true }
  );
  return <p>{held.status === "ready" ? held.data : held.status}</p>;
}

const unanswered = () => new Promise<string>(() => {});
const serverSeeds = () => [seedDashboardRead(KEY, Promise.resolve("read by the server"))];

async function write() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Write" })));
}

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
  it("resolves a server read to its data and when the read started", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const server = Promise.withResolvers<string>();
    const [, read] = seedDashboardRead(KEY, server.promise);
    now.mockReturnValue(5_000);
    server.resolve("read by the server");

    await expect(read).resolves.toEqual({ data: "read by the server", readAt: 1_000 });
  });
});

describe("DashboardReadSeeds", () => {
  it("gives the mount that takes the seed the server's read, without reading the key again", async () => {
    const read = vi.fn(unanswered);
    await mount(<Page seeds={serverSeeds()} readers={1} read={read} />);

    expect(await screen.findByText("read by the server")).toBeTruthy();
    expect(screen.queryByText("reading")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("starts a later mount from the seed, and reads the key again from there", async () => {
    const read = vi.fn(unanswered);
    const seeds = serverSeeds();
    const rerender = await mount(<Page seeds={seeds} readers={1} read={read} />);
    await screen.findByText("read by the server");

    rerender(<Page seeds={seeds} readers={0} read={read} />);
    rerender(<Page seeds={seeds} readers={1} read={read} />);

    expect(screen.getByText("read by the server")).toBeTruthy();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  });

  it.each<[string, () => Promise<string>, string]>([
    ["its data", () => Promise.resolve("read by the browser"), "read by the browser"],
    ["its failure", () => Promise.reject(new Error("browser read failed")), "error"],
  ])(
    "reads a key whose server read failed in the browser, once for all its readers, showing %s",
    async (_outcome, answer, shown) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const read = vi.fn(answer);
      const seeds = [seedDashboardRead(KEY, Promise.reject(new Error("server read failed")))];

      await mount(<Page seeds={seeds} readers={3} read={read} />);

      expect(await screen.findAllByText(shown)).toHaveLength(3);
      expect(read).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('"event":"sdp_web_seed_read_failed"')
      );
    }
  );

  it("shows a seed older than ten seconds, and reads the key again", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const answer = Promise.withResolvers<string>();
    const read = vi.fn(() => answer.promise);
    const seeds = serverSeeds();
    await Promise.all(seeds.map(([, seed]) => seed));
    now.mockReturnValue(11_001);

    await mount(<Page seeds={seeds} readers={1} read={read} />);

    expect(screen.getByText("read by the server")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
    answer.resolve("read by the browser");
    expect(await screen.findByText("read by the browser")).toBeTruthy();
  });

  it.each<[string, boolean]>([
    ["never read in the browser", false],
    ["read in the browser before it", true],
  ])(
    "shows a seed from before a write to its key, %s, as loading until one browser read for all its readers",
    async (_history, readBefore) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const answer = Promise.withResolvers<string>();
      const read = vi.fn(() => answer.promise);
      const seeds = serverSeeds();
      const writes = custodyQueryKeys.isWalletLiveDataKey;
      const rerender = await mount(
        <Page seeds={seeds} readers={readBefore ? 1 : 0} read={read} writes={writes} />
      );
      rerender(<Page seeds={seeds} readers={0} read={read} writes={writes} />);
      now.mockReturnValue(2_000);
      await write();

      await act(async () =>
        rerender(<Page seeds={seeds} readers={3} read={read} writes={writes} />)
      );

      expect(screen.getAllByText("loading")).toHaveLength(3);
      expect(screen.queryByText("read by the server")).toBeNull();
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      answer.resolve("read by the browser");
      expect(await screen.findAllByText("read by the browser")).toHaveLength(3);
    }
  );

  it("shows a seed whose read started before a write to its key and ended after, as loading until the browser's read", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const server = Promise.withResolvers<string>();
    const seeds = [seedDashboardRead(KEY, server.promise)];
    const answer = Promise.withResolvers<string>();
    const read = vi.fn(() => answer.promise);
    const writes = custodyQueryKeys.isWalletLiveDataKey;
    const rerender = await mount(<Page seeds={seeds} readers={0} read={read} writes={writes} />);
    now.mockReturnValue(2_000);
    await write();
    now.mockReturnValue(13_000);
    server.resolve("read by the server");

    await act(async () => rerender(<Page seeds={seeds} readers={1} read={read} writes={writes} />));

    expect(screen.getByText("loading")).toBeTruthy();
    expect(screen.queryByText("read by the server")).toBeNull();
    answer.resolve("read by the browser");
    expect(await screen.findByText("read by the browser")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shows and keeps a seeded key's own seed when a list that keeps its previous rows moves onto it", async () => {
    const seeds = [
      seedDashboardRead(
        custodyQueryKeys.walletBalances({ walletId: "wallet_two" }),
        Promise.resolve("wallet two seed")
      ),
    ];
    const page = (walletId: string) => (
      <DashboardReadSeeds seeds={seeds}>
        <Suspense fallback={<p>waiting</p>}>
          <Paged walletId={walletId} />
        </Suspense>
      </DashboardReadSeeds>
    );
    const rerender = await mount(page("wallet_one"));
    expect(await screen.findByText("wallet one rows")).toBeTruthy();

    await act(async () => rerender(page("wallet_two")));
    expect(screen.getByText("wallet two seed")).toBeTruthy();
    await act(async () => rerender(page("wallet_one")));
    expect(screen.getByText("wallet one rows")).toBeTruthy();
    await act(async () => rerender(page("wallet_two")));

    expect(screen.getByText("wallet two seed")).toBeTruthy();
  });

  it.each<[string, (key: Arguments) => boolean, number]>([
    ["a write to other keys", custodyQueryKeys.isWalletInventoryKey, 1_000],
    ["a seed read over ten seconds after the write", custodyQueryKeys.isWalletLiveDataKey, 11_001],
  ])("takes a seed as the first read after %s", async (_case, writes, seededAt) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const read = vi.fn(unanswered);
    const rerender = await mount(<Page seeds={[]} readers={0} read={read} writes={writes} />);
    await write();
    now.mockReturnValue(seededAt);

    const seeds = serverSeeds();
    await act(async () => rerender(<Page seeds={seeds} readers={1} read={read} writes={writes} />));

    expect(screen.getByText("read by the server")).toBeTruthy();
    expect(screen.queryByText("reading")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});

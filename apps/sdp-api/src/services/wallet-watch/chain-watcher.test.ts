import type { ClusterAccountWatcher } from "@sdp/rpc/subscriptions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WalletChange, WalletWatchLease } from "@/db/wallet-watch-notifications";
import {
  LEASE_TTL_MS,
  startWalletChainWatcher,
  type WalletChainWatcherDeps,
} from "./chain-watcher";

const lease: WalletWatchLease = {
  environment: "sandbox",
  walletId: "wallet-1",
  address: "11111111111111111111111111111111",
};

/** A watcher that accepts and confirms every key at once. */
function fakeWatcher(): ClusterAccountWatcher {
  return {
    watch: () => true,
    unwatch: () => {},
    live: () => true,
    watching: () => true,
    subscriptionCount: () => 0,
    close: vi.fn(),
  };
}

describe("startWalletChainWatcher", () => {
  let notices: WalletChange[];
  let received: (lease: WalletWatchLease) => void;
  let watchers: ClusterAccountWatcher[];
  let listTokenAccounts: ReturnType<typeof vi.fn<WalletChainWatcherDeps["listTokenAccounts"]>>;
  let stop: () => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    notices = [];
    watchers = [];
    listTokenAccounts = vi.fn<WalletChainWatcherDeps["listTokenAccounts"]>();
    const deps: WalletChainWatcherDeps = {
      notify: async (change) => {
        notices.push(change);
      },
      listen: (handlers) => {
        received = handlers.received;
        return { connected: () => true, stop: async () => {} };
      },
      createWatcher: () => {
        const watcher = fakeWatcher();
        watchers.push(watcher);
        return watcher;
      },
      listTokenAccounts,
    };
    stop = startWalletChainWatcher(
      { DATABASE_URL: "postgresql://unused" },
      ["sandbox"],
      (_environment, work) => work(),
      () => {},
      deps
    ).stop;
  });

  afterEach(async () => {
    await stop();
    vi.useRealTimers();
  });

  const lastWatching = () => notices.filter((notice) => notice.kind === "watching").at(-1);

  it("stays off live until the token accounts are listed, retrying on the sweep", async () => {
    listTokenAccounts.mockRejectedValueOnce(new Error("rpc down"));
    listTokenAccounts.mockResolvedValue([]);

    received(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(lastWatching()).toMatchObject({ walletId: "wallet-1", live: false });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(listTokenAccounts).toHaveBeenCalledTimes(2);
    expect(lastWatching()).toMatchObject({ walletId: "wallet-1", live: true });
  });

  it("closes the socket once the last lease lapses and reopens on the next", async () => {
    listTokenAccounts.mockResolvedValue([]);
    received(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(watchers).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(LEASE_TTL_MS + 30_000);
    expect(watchers[0]?.close).toHaveBeenCalledOnce();

    received(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(watchers).toHaveLength(2);
  });
});

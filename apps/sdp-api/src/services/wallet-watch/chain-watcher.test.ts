import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WalletChange, WalletWatchLease } from "@/db/wallet-watch-notifications";
import { LEASE_TTL_MS, startWalletChainWatcher } from "./chain-watcher";

const mocks = vi.hoisted(() => ({
  notices: [] as unknown[],
  received: null as ((lease: unknown) => void) | null,
  watchers: [] as Array<{ close: ReturnType<typeof vi.fn> }>,
  readTokenAccounts: vi.fn(),
}));

vi.mock("@/db/wallet-watch-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/wallet-watch-notifications")>()),
  notifyWalletChannel: async (_env: unknown, _channel: string, change: unknown) => {
    mocks.notices.push(change);
  },
  listenOnWalletChannel: (
    _env: unknown,
    _channel: string,
    _schema: unknown,
    handlers: { received: (lease: unknown) => void }
  ) => {
    mocks.received = handlers.received;
    return { connected: () => true, stop: async () => {} };
  },
}));
vi.mock("@sdp/rpc/subscriptions", () => ({
  createClusterAccountWatcher: () => {
    const watcher = {
      watch: vi.fn(() => true),
      unwatch: vi.fn(),
      live: () => true,
      watching: () => true,
      subscriptionCount: () => 0,
      close: vi.fn(),
    };
    mocks.watchers.push(watcher);
    return watcher;
  },
}));
vi.mock("@sdp/rpc/factory", () => ({ createClusterRpc: () => ({}) }));
vi.mock("@sdp/rpc/scope", () => ({ currentClusterScope: () => ({ cluster: "devnet" }) }));
vi.mock("@sdp/solana/address", () => ({
  deriveAssociatedTokenAddress: async (_owner: string, mint: string) => `ata-${mint}`,
}));
vi.mock("@/routes/payments/token-accounts", () => ({
  readOwnerAssociatedTokenAccounts: mocks.readTokenAccounts,
}));
vi.mock("@/runtime/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

const lease: WalletWatchLease = {
  environment: "sandbox",
  walletId: "wallet-1",
  address: "11111111111111111111111111111111",
};

function watching(): Array<Extract<WalletChange, { kind: "watching" }>> {
  return mocks.notices.filter(
    (notice): notice is Extract<WalletChange, { kind: "watching" }> =>
      typeof notice === "object" &&
      notice !== null &&
      "kind" in notice &&
      notice.kind === "watching"
  );
}

describe("startWalletChainWatcher", () => {
  let stop: () => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.notices.length = 0;
    mocks.watchers.length = 0;
    mocks.readTokenAccounts.mockReset();
    stop = startWalletChainWatcher({} as never, ["sandbox"], (_environment, work) => work()).stop;
  });

  afterEach(async () => {
    await stop();
    vi.useRealTimers();
  });

  it("stays off live until the token accounts are listed, retrying on the sweep", async () => {
    mocks.readTokenAccounts.mockRejectedValueOnce(new Error("rpc down"));
    mocks.readTokenAccounts.mockResolvedValue([]);

    mocks.received?.(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(watching().at(-1)).toMatchObject({ walletId: "wallet-1", live: false });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.readTokenAccounts).toHaveBeenCalledTimes(2);
    expect(watching().at(-1)).toMatchObject({ walletId: "wallet-1", live: true });
  });

  it("closes the socket once the last lease lapses and reopens on the next", async () => {
    mocks.readTokenAccounts.mockResolvedValue([]);
    mocks.received?.(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.watchers).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(LEASE_TTL_MS + 30_000);
    expect(mocks.watchers[0]?.close).toHaveBeenCalledOnce();

    mocks.received?.(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.watchers).toHaveLength(2);
  });
});

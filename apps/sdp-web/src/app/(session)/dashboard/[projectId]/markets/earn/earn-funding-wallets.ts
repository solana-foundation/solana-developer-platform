"use client";

import { CUSTODY_PROVIDER_CAPABILITIES, isCustodyProvider } from "@sdp/types/custody";
import type { EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import type { ActivityWallet } from "@sdp/types/unified-transactions";
import { useCallback, useEffect } from "react";
import useSWR, { type Cache, unstable_serialize, useSWRConfig } from "swr";
import { z } from "zod";
import { shortenMarketAddress } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import { custodyWalletTokenBalanceSchema } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { dashboardRequest } from "@/lib/dashboard-fetch";

/**
 * Funding wallets for the deposit flow: the org's own SDP wallets, plus the
 * display helpers every surface that names one needs.
 *
 * An SDP wallet is the funding source, never the Earn product itself. For a
 * custodial program the operator transfers funds to the provider's address, so
 * the choice shapes instructions only. For a `vault_direct` deposit the chosen
 * custody-wallet row is sent to the API because that wallet signs the on-chain
 * deposit and holds the resulting shares. One live wallet inventory serves
 * both flows; their write contracts remain deliberately separate.
 */

/**
 * The wallet fields this seam actually promises its callers, PARSED rather than
 * asserted.
 *
 * The envelope walk this replaced proved only that `data.wallets` was an array
 * and then cast the rows to the full custody type — so a response missing
 * `publicKey` (the address a deposit is signed from) type-checked as a complete
 * wallet and failed later, somewhere else. Parsing here means a malformed row
 * fails loudly at the boundary that read it. The row type is derived from this
 * schema, so the two cannot drift.
 */
const earnFundingWalletSchema = z.object({
  id: z.string(),
  walletId: z.string(),
  publicKey: z.string(),
  /**
   * The provider labels the wallet and its fee arrangement. An unfamiliar
   * provider id must still leave the wallet usable.
   */
  provider: z.string().optional(),
  label: z.string().nullable(),
  purpose: z.string().nullable(),
  status: z.enum(["active", "inactive"]),
  isRuntimeExecutionAllowed: z.boolean(),
  custodyConnectionId: z.string().optional(),
  balances: z.array(custodyWalletTokenBalanceSchema).optional(),
});

/**
 * An invalid success envelope is an upstream failure, not an empty wallet list.
 * Treating it as `[]` would disable deposits while claiming the org simply has
 * no wallets.
 */
const fundingWalletsResponseSchema = z.object({
  data: z.object({
    wallets: z.array(earnFundingWalletSchema),
  }),
});

const fundingWalletBalanceResponseSchema = z.object({
  data: z.object({
    balanceReadContext: z
      .object({ minimumSlot: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
      .optional(),
    walletBalances: z.object({
      balances: z.array(custodyWalletTokenBalanceSchema),
    }),
  }),
});

export type EarnFundingWallet = z.infer<typeof earnFundingWalletSchema>;

/**
 * Balances come from live RPC reads, so they are opt-in per request and served
 * from short-TTL caches on both sides. The deposit section's Max and its
 * over-balance block read them; a wallet whose balances did not read blocks
 * nothing, since the API checks the transaction it builds.
 */
const WALLETS_PATH = "/api/dashboard/wallets?view=summary&includeBalances=true";

export async function fetchFundingWallets(): Promise<EarnFundingWallet[]> {
  const response = await dashboardRequest(WALLETS_PATH, {});
  if (!response.ok) {
    throw new Error(`Request failed (${response.status})`);
  }
  const parsed = fundingWalletsResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Invalid custody wallet response");
  }
  // Only usable funding sources: an inactive wallet cannot originate a transfer.
  return parsed.data.data.wallets.filter((wallet) => wallet.status === "active");
}

/**
 * Read one wallet directly from the uncached Payments balance endpoint.
 *
 * The collection endpoint intentionally keeps a short API-side cache for
 * normal dashboard reads. That cache is the wrong source immediately after a
 * vault movement settles: both the submit refresh and the settlement refresh
 * can otherwise land inside the same cache window and leave the holdings
 * workspace frozen on the pre-transaction balance.
 */
export async function fetchLiveFundingWalletBalance(
  walletId: string,
  minimumSlot?: number
): Promise<NonNullable<EarnFundingWallet["balances"]>> {
  const query = minimumSlot === undefined ? "" : `?minimumSlot=${minimumSlot}`;
  const response = await dashboardRequest(
    `/api/dashboard/payments/wallets/${encodeURIComponent(walletId)}/balances${query}`,
    { cache: "no-store" }
  );
  if (!response.ok) {
    throw new Error(`Request failed (${response.status})`);
  }
  const parsed = fundingWalletBalanceResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Invalid custody wallet balance response");
  }
  if (
    minimumSlot !== undefined &&
    (parsed.data.data.balanceReadContext?.minimumSlot ?? -1) < minimumSlot
  ) {
    throw new Error("Wallet balance read did not establish confirmation freshness");
  }
  return parsed.data.data.walletBalances.balances;
}

/**
 * Refresh the requested wallets and every binding of their chain addresses.
 * A complete snapshot refresh omits the ids. Reject a failed selected read so
 * the holdings workspace cannot publish the position side without its
 * verified cash side.
 */
export async function refreshFundingWalletBalances(
  wallets: readonly EarnFundingWallet[],
  minimumSlot?: number | ReadonlyMap<string, number>,
  custodyWalletIds?: readonly string[]
): Promise<EarnFundingWallet[]> {
  const addresses = fundingWalletAddresses(wallets, custodyWalletIds);
  const slotsByAddress = fundingWalletSlotsByAddress(wallets, minimumSlot);
  const reads = new Map<string, ReturnType<typeof fetchLiveFundingWalletBalance>>();
  return Promise.all(
    wallets.map(async (wallet) => {
      if (!addresses.has(wallet.publicKey)) return wallet;
      let read = reads.get(wallet.publicKey);
      if (read === undefined) {
        const slot = slotsByAddress.get(wallet.publicKey);
        read = fetchLiveFundingWalletBalance(wallet.walletId, slot);
        reads.set(wallet.publicKey, read);
      }
      return { ...wallet, balances: await read };
    })
  );
}

function fundingWalletAddresses(
  wallets: readonly EarnFundingWallet[],
  custodyWalletIds: readonly string[] | undefined
): ReadonlySet<string> {
  if (custodyWalletIds === undefined) return new Set(wallets.map((wallet) => wallet.publicKey));
  const byId = new Map(wallets.map((wallet) => [wallet.id, wallet]));
  return new Set(
    custodyWalletIds.map((id) => {
      const wallet = byId.get(id);
      if (wallet === undefined) throw new Error("Confirmed movement wallet is not available");
      return wallet.publicKey;
    })
  );
}

function fundingWalletSlotsByAddress(
  wallets: readonly EarnFundingWallet[],
  minimumSlot: number | ReadonlyMap<string, number> | undefined
): ReadonlyMap<string, number> {
  const slots = new Map<string, number>();
  for (const wallet of wallets) {
    const slot = typeof minimumSlot === "number" ? minimumSlot : minimumSlot?.get(wallet.id);
    if (slot !== undefined)
      slots.set(wallet.publicKey, Math.max(slots.get(wallet.publicKey) ?? 0, slot));
  }
  return slots;
}

interface FundingWalletObservation {
  version: number;
  minimumSlot: number | undefined;
}

interface FundingWalletSnapshot {
  inventoryVersion: number;
  wallets: EarnFundingWallet[];
  observations: ReadonlyMap<string, FundingWalletObservation>;
}

interface FundingWalletRead {
  wallets: EarnFundingWallet[];
  addresses: ReadonlySet<string>;
  minimumSlots: ReadonlyMap<string, number>;
  version: number;
  targeted: boolean;
  reusedInventory: boolean;
}

/**
 * How long the wallet list keeps reading each wallet live after a refresh. The API caches the
 * list's balances (`WALLET_BALANCE_CACHE_TTL_MS`, 10 s), so a sooner read could bring back one from
 * before the refresh.
 */
const LIVE_BALANCES_MS = 30_000;

interface FundingWalletRefreshCoordinator {
  consumers: number;
  /** In epoch milliseconds, when the wallet list goes back to the API's cached balances. */
  liveUntilMs: number;
  minimumSlot: number | undefined;
  walletMinimumSlots: Map<string, number>;
  inFlight: Map<string, Promise<FundingWalletRead>>;
  version: number;
}

// The dashboard replaces its provider on session, organization or project changes.
// Share coordination between its holdings and dialog consumers, never across scopes.
const fundingWalletCoordinators = new WeakMap<
  Cache,
  Map<string, FundingWalletRefreshCoordinator>
>();

function fundingWalletCoordinator(cache: Cache, key: string): FundingWalletRefreshCoordinator {
  let coordinators = fundingWalletCoordinators.get(cache);
  if (coordinators === undefined) {
    coordinators = new Map();
    fundingWalletCoordinators.set(cache, coordinators);
  }
  let coordinator = coordinators.get(key);
  if (coordinator === undefined) {
    coordinator = {
      consumers: 0,
      liveUntilMs: 0,
      minimumSlot: undefined,
      walletMinimumSlots: new Map(),
      inFlight: new Map(),
      version: 0,
    };
    coordinators.set(key, coordinator);
  }
  return coordinator;
}

/** Merge only verified observations, retaining newer reads from any mounted consumer. */
function mergeFundingWalletRead(
  current: FundingWalletSnapshot | undefined,
  read: FundingWalletRead,
  coordinator: FundingWalletRefreshCoordinator
): FundingWalletSnapshot {
  if (read.reusedInventory && current === undefined)
    throw new Error("Wallet inventory changed while refreshing balances");
  const keepInventory =
    current !== undefined && (read.reusedInventory || current.inventoryVersion > read.version);
  const inventory = keepInventory ? current.wallets : read.wallets;
  const previousByAddress = new Map(current?.wallets.map((wallet) => [wallet.publicKey, wallet]));
  const incomingByAddress = new Map(read.wallets.map((wallet) => [wallet.publicKey, wallet]));
  const requiredSlots = fundingWalletSlotsByAddress(
    inventory,
    coordinator.minimumSlot ?? coordinator.walletMinimumSlots
  );
  const inventoryAddresses = new Set(inventory.map((wallet) => wallet.publicKey));
  if (read.targeted && [...read.addresses].some((address) => !inventoryAddresses.has(address)))
    throw new Error("Wallet inventory changed while refreshing balances");
  const observations = new Map(
    [...(current?.observations ?? [])].filter(([address]) => inventoryAddresses.has(address))
  );
  const wallets = inventory.map((wallet) => {
    const address = wallet.publicKey;
    const previous = previousByAddress.get(address);
    if (!read.addresses.has(address))
      return previous === undefined ? wallet : { ...wallet, balances: previous.balances };
    const observation = current?.observations.get(address);
    const requiredSlot = requiredSlots.get(address) ?? 0;
    if (
      previous !== undefined &&
      observation !== undefined &&
      observation.version > read.version &&
      (observation.minimumSlot ?? 0) >= requiredSlot
    )
      return { ...wallet, balances: previous.balances };
    const minimumSlot = read.minimumSlots.get(address);
    if ((minimumSlot ?? 0) < requiredSlot) {
      if (previous !== undefined) return { ...wallet, balances: previous.balances };
      throw new Error("A newer wallet balance confirmation is pending");
    }
    const incoming = incomingByAddress.get(address);
    if (incoming === undefined) throw new Error("Refreshed wallet balance is missing");
    observations.set(address, { version: read.version, minimumSlot });
    return { ...wallet, balances: incoming.balances };
  });
  return {
    wallets,
    observations,
    inventoryVersion: keepInventory ? current.inventoryVersion : read.version,
  };
}

/** Identical sweeps share live reads; a movement reuses the current wallet inventory. */
export function useEarnFundingWallets() {
  const { cache } = useSWRConfig();
  const key = earnQueryKeys.fundingWallets();
  const coordinator = fundingWalletCoordinator(cache, unstable_serialize(key));
  useEffect(() => {
    coordinator.consumers += 1;
    return () => {
      coordinator.consumers -= 1;
    };
  }, [coordinator]);
  const sweep = useCallback(
    (
      readLive: boolean,
      knownWallets?: readonly EarnFundingWallet[],
      custodyWalletIds?: readonly string[]
    ): Promise<FundingWalletRead> => {
      const live = readLive || Date.now() < coordinator.liveUntilMs;
      if (!live) {
        // The list has every movement these floors stand for by now, and can't prove a slot.
        coordinator.minimumSlot = undefined;
        coordinator.walletMinimumSlots.clear();
      }
      const floor = coordinator.minimumSlot;
      const floors = new Map(coordinator.walletMinimumSlots);
      const requestKey = JSON.stringify([
        live,
        custodyWalletIds === undefined ? null : [...custodyWalletIds].sort(),
        floor ?? null,
        [...floors].sort(([left], [right]) => left.localeCompare(right)),
      ]);
      const running = coordinator.inFlight.get(requestKey);
      if (running !== undefined) return running;
      const version = ++coordinator.version;
      const started = (async (): Promise<FundingWalletRead> => {
        const knownIds = new Set(knownWallets?.map((wallet) => wallet.id));
        const reusedInventory =
          custodyWalletIds !== undefined &&
          knownWallets !== undefined &&
          custodyWalletIds.every((id) => knownIds.has(id));
        const inventory =
          reusedInventory && knownWallets !== undefined
            ? knownWallets
            : await fetchFundingWallets();
        const wallets = live
          ? await refreshFundingWalletBalances(inventory, floor ?? floors, custodyWalletIds)
          : [...inventory];
        return {
          wallets,
          addresses: fundingWalletAddresses(wallets, custodyWalletIds),
          minimumSlots: fundingWalletSlotsByAddress(wallets, floor ?? floors),
          version,
          targeted: custodyWalletIds !== undefined,
          reusedInventory,
        };
      })();
      const settle = () => {
        if (coordinator.inFlight.get(requestKey) === started)
          coordinator.inFlight.delete(requestKey);
      };
      coordinator.inFlight.set(requestKey, started);
      started.then(settle, settle);
      return started;
    },
    [coordinator]
  );
  const { data, error, isLoading, mutate } = useSWR(key, async () =>
    mergeFundingWalletRead(undefined, await sweep(false), coordinator)
  );
  const refreshBalances = useCallback(
    async (slot?: number, custodyWalletIds?: readonly string[]) => {
      if (coordinator.consumers === 0) return undefined;
      // Later inventory reads must not replace live observations with cached cash.
      coordinator.liveUntilMs = Date.now() + LIVE_BALANCES_MS;
      if (slot !== undefined) {
        if (custodyWalletIds && coordinator.minimumSlot === undefined) {
          for (const id of custodyWalletIds)
            coordinator.walletMinimumSlots.set(
              id,
              Math.max(coordinator.walletMinimumSlots.get(id) ?? 0, slot)
            );
        } else {
          coordinator.minimumSlot = Math.max(
            coordinator.minimumSlot ?? 0,
            slot,
            ...coordinator.walletMinimumSlots.values()
          );
        }
      }
      // Consumers can unmount during this shared read, so recheck after it settles.
      // react-doctor-disable-next-line async-defer-await
      const read = await sweep(true, data?.wallets, custodyWalletIds);
      // A replaced project/organization provider has no cache left to update.
      if (coordinator.consumers === 0) return undefined;
      // Merge at completion so concurrent consumers preserve each other's wallets.
      const published = await mutate(
        (current) => mergeFundingWalletRead(current, read, coordinator),
        {
          revalidate: false,
          throwOnError: true,
        }
      );
      if (published !== undefined) {
        const required = fundingWalletSlotsByAddress(
          published.wallets,
          coordinator.minimumSlot ?? coordinator.walletMinimumSlots
        );
        for (const address of read.addresses) {
          if (
            (published.observations.get(address)?.minimumSlot ?? 0) < (required.get(address) ?? 0)
          )
            throw new Error("A newer wallet balance confirmation is pending");
        }
      }
      return published?.wallets;
    },
    [coordinator, data?.wallets, mutate, sweep]
  );
  return {
    wallets: data?.wallets,
    error,
    isLoading,
    refresh: () => void mutate(),
    refreshBalances,
  };
}

// --- Display helpers -------------------------------------------------------

/**
 * What to call a wallet on screen. THE single source for this: a wallet label is
 * user-set and nullable, and `||` (not `??`) is required so a label of spaces
 * falls back instead of rendering an empty name.
 */
export function walletDisplayName(wallet: EarnFundingWallet | undefined, fallback: string): string {
  return wallet?.label?.trim() || fallback;
}

/** What a list, a filter or a sentence calls a custody wallet: its label, else its short address. */
export function fundingWalletName(wallet: EarnFundingWallet): string {
  return walletDisplayName(wallet, shortenMarketAddress(wallet.publicKey));
}

/**
 * A custody wallet's name (`fundingWalletName`), found by its id.
 *
 * @param walletId - The custody wallet's SDP id, which never renders.
 * @param walletById - The wallet list, by id.
 * @param unknown - What to call a wallet the list does not hold.
 * @returns The wallet's name.
 */
export function custodyWalletName(
  walletId: string,
  walletById: ReadonlyMap<string, EarnFundingWallet>,
  unknown: string
): string {
  const wallet = walletById.get(walletId);
  return wallet === undefined ? unknown : fundingWalletName(wallet);
}

export function movementSource(
  operation: Pick<Operation, "intent" | "result">,
  position: Pick<EarnVaultPosition, "custodyWalletId"> | undefined
) {
  return operation.intent.kind === "earn.deposit"
    ? operation.intent.source
    : (operation.result?.source ??
        (position === undefined ? undefined : { walletId: position.custodyWalletId }));
}

/** Read the existing wallet inventory without starting a balance refresh for a fee label. */
export function useProviderSetsFee(operation: Operation, position?: EarnVaultPosition) {
  const source = movementSource(operation, position);
  const walletId = source && "walletId" in source ? source.walletId : undefined;
  const { data } = useSWR<FundingWalletSnapshot>(
    walletId && operation.terms.fees === null ? earnQueryKeys.fundingWallets() : null,
    null
  );
  const provider =
    operation.nextAction?.type === "sign_in_provider"
      ? operation.nextAction.provider
      : data?.wallets.find(({ id }) => id === walletId)?.provider;
  if (provider === undefined || !isCustodyProvider(provider)) return false;
  const capabilities = CUSTODY_PROVIDER_CAPABILITIES[provider];
  return capabilities.supportsAsyncTransactions && !capabilities.supportsSynchronousSigning;
}

/**
 * The wallet an Earn movement moves, by the one rule Activity and Needs action name it by: a
 * deposit's source, or the source SDP recorded for a withdrawal, else its position's custody
 * wallet. A custody wallet reads as `custodyWalletName` does; an owner wallet by its reference or address.
 * Only Solana addresses render, never an SDP id.
 *
 * @param operation - The operation behind the movement.
 * @param position - The position a withdrawal names, when the positions read holds it.
 * @param walletById - The wallet list, by id.
 * @param unknown - What to call a wallet neither the movement nor the list names.
 * @returns The wallet's name.
 */
export function earnMovementWallet(
  operation: Pick<Operation, "intent" | "result"> & { activityWallet?: ActivityWallet },
  position: Pick<EarnVaultPosition, "custodyWalletId"> | undefined,
  walletById: ReadonlyMap<string, EarnFundingWallet>,
  unknown: string
): string {
  const source = movementSource(operation, position);
  if (operation.activityWallet)
    return (
      operation.activityWallet.externalId ?? shortenMarketAddress(operation.activityWallet.address)
    );
  if (source === undefined) return unknown;
  if ("ownerAddress" in source) return shortenMarketAddress(source.ownerAddress);
  return custodyWalletName(source.walletId, walletById, unknown);
}

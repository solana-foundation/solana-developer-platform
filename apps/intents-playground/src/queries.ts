// What the playground reads from the service and the local wallet, as react-query queries. Each
// query's key names what it reads, so a component asks for data and never fetches it by hand.

import {
  keepPreviousData,
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { api, type Bunker, interfaceForm, ServiceError, type Wallet } from "@/api";
import { type Connected, connectedWallet } from "@/browser-wallet";
import { bunkerMode } from "@/bunker";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false, staleTime: Number.POSITIVE_INFINITY },
  },
});

/// The indexer reads a landed transaction a moment after it lands, so the ring reads again after it.
const INDEXER_LAG_MS = 3000;

export function useRegistry() {
  return useQuery({ queryKey: ["registry"], queryFn: api.registry });
}

export function useConnectedWallet(): Connected | null {
  return useSyncExternalStore(connectedWallet.subscribe, connectedWallet.get);
}

/// The local wallet's keys, then the connected browser wallet's account.
export function useBunkerMode(): boolean {
  return useSyncExternalStore(bunkerMode.subscribe, bunkerMode.get);
}

/// The connected wallet's bunker, while bunker mode is on.
export function useBunker() {
  const connected = useConnectedWallet();
  const owner = connected?.account.address ?? null;
  const enabled = useBunkerMode() && owner !== null;

  return useQuery({
    queryKey: ["bunker", owner],
    queryFn: () => api.bunker(owner ?? ""),
    enabled,
    select: (bunker) => (enabled ? bunker : null),
  });
}

/// The local wallets, then the browser wallet: its bunker's vault in bunker mode, or its account.
export function useWallets() {
  const connected = useConnectedWallet();
  const bunker = useBunker().data ?? null;
  const mode = useBunkerMode();
  const local = useQuery({ queryKey: ["wallets"], queryFn: api.wallets });
  const data = useMemo(
    () =>
      local.data === undefined
        ? undefined
        : [...local.data, ...browserWallets(connected, mode, bunker)],
    [local.data, connected, bunker, mode]
  );

  return { ...local, data };
}

function browserWallets(
  connected: Connected | null,
  mode: boolean,
  bunker: Bunker | null
): Wallet[] {
  if (connected === null) return [];

  if (!mode)
    return [
      { name: `me (${connected.wallet.name})`, address: connected.account.address, mine: true },
    ];

  return bunker === null
    ? []
    : [{ name: `me (${connected.wallet.name} bunker)`, address: bunker.vault, mine: true }];
}

/// One published interface version, with its definition and the registry's bytes.
export function useInterfaceVersion(id: string | null, version: string | null) {
  return useQuery({
    queryKey: ["interface", id, version],
    queryFn: () => api.interfaceVersion(id ?? "", version ?? ""),
    enabled: id !== null && version !== null,
  });
}

/// The form of one interface version, from the same read as `useInterfaceVersion`.
export function useInterfaceForm(id: string | null, version: string | null) {
  return useQuery({
    queryKey: ["interface", id, version],
    queryFn: () => api.interfaceVersion(id ?? "", version ?? ""),
    select: (published) => interfaceForm(published.document),
    enabled: id !== null && version !== null,
  });
}

/// Each implementation of the interface with its status for `body`, read 250 ms after the inputs
/// stop changing. The last answer stays while the next one loads.
export function useMatches(id: string | null, version: string | null, body: object | null) {
  const settled = useDebounced(body === null ? null : JSON.stringify(body), 250);

  return useQuery({
    queryKey: ["matches", id, version, settled],
    queryFn: () => api.matches(id ?? "", version ?? "", JSON.parse(settled ?? "{}")),
    enabled: id !== null && version !== null && settled !== null,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
}

export function useImplementationVersion(id: string | null, version: string | null) {
  return useQuery({
    queryKey: ["implementation", id, version],
    queryFn: () => api.implementationVersion(id ?? "", version ?? ""),
    enabled: id !== null && version !== null,
  });
}

export function useCircuitVersion(id: string, version: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["circuit", id, version],
    queryFn: () => api.circuitVersion(id, version ?? ""),
    enabled: enabled && version !== null,
  });
}

/// Each local wallet's private balances. `noRing` means the wallet started without Privacy Rings.
export function useRing() {
  const ring = useQuery({ queryKey: ["ring"], queryFn: api.ring, staleTime: 0 });
  const noRing = ring.error instanceof ServiceError && ring.error.code === "noRing";

  return { ...ring, noRing };
}

/// Reads the ring again once the indexer has read a transaction that just landed.
export function useRefreshRing() {
  const client = useQueryClient();

  return () => {
    setTimeout(() => client.invalidateQueries({ queryKey: ["ring"] }), INDEXER_LAG_MS);
  };
}

export function useShield() {
  const refresh = useRefreshRing();

  return useMutation({
    mutationFn: ({ address, lamports }: { address: string; lamports: number }) =>
      api.shield(address, lamports),
    onSuccess: refresh,
  });
}

export function useAdapterMode() {
  return useMutation({ mutationFn: api.adapterMode });
}

/// `value`, once it has not changed for `delay` milliseconds.
function useDebounced<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);

    return () => clearTimeout(timer);
  }, [value, delay]);

  return settled;
}

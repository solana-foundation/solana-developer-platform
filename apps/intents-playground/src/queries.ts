// What the playground reads from the service and the local wallet, as react-query queries. Each
// query's key names what it reads, so a component asks for data and never fetches it by hand.

import {
  keepPreviousData,
  QueryClient,
  type QueryKey,
  queryOptions,
  type UseQueryResult,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import {
  api,
  type Bunker,
  type InterfaceDefinition,
  interfaceForm,
  type Published,
  ServiceError,
  type Wallet,
} from "@/api";
import { type Connected, connectedWallet } from "@/browser-wallet";
import { bunkerMode, bunkerOf } from "@/bunker";
import { type LabelRun, labelRuns } from "@/label-runs";
import { type Suggestion, suggestionsOf } from "@/labels";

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
    queryFn: () => bunkerOf(owner ?? ""),
    enabled,
    staleTime: 5000,
    refetchInterval: enabled ? 5000 : false,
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

/// The labels that the page adds to the bunker's book, while a run is open.
export function useLabelRun(): LabelRun | null {
  return useSyncExternalStore(labelRuns.subscribe, labelRuns.get);
}

/// The book of the bunker's vault, while bunker mode is on.
export function useBook() {
  const vault = useBunker().data?.vault ?? null;

  return useQuery({
    queryKey: ["book", vault],
    queryFn: () => api.book(vault ?? ""),
    enabled: vault !== null,
  });
}

/// Reads the bunker's book again, after a `labels.add` lands.
export function useRefreshBook() {
  const client = useQueryClient();

  return () => {
    client.invalidateQueries({ queryKey: ["book"] }).catch(() => undefined);
  };
}

/// An organization's labels list by its id, such as `solana.org/assets`.
export function useLabelList(id: string | null) {
  return useQuery({
    queryKey: ["labels", id],
    queryFn: () => api.labelList(id ?? ""),
    enabled: id !== null,
  });
}

/// The entries of an organization's list, each with its publisher. `null` until the list loads.
export function useSuggestions(id: string | null): Suggestion[] | null {
  const list = useLabelList(id).data;

  return useMemo(
    () => (id === null || list === undefined ? null : suggestionsOf(id, list.entries)),
    [id, list]
  );
}

/// Each organization list that an interface of the registry names in `suggestions`, by id.
export function useSuggestionLists(): string[] {
  const interfaces = useRegistry().data?.interfaces ?? [];

  return useQueries({
    queries: interfaces.flatMap((listed) =>
      listed.shown === null ? [] : [interfaceVersionQuery(listed.id, listed.shown)]
    ),
    combine: suggestionIds,
  });
}

function suggestionIds(results: UseQueryResult<Published<InterfaceDefinition>>[]): string[] {
  const ids = results.flatMap((result) => result.data?.document.suggestions ?? []);

  return [...new Set(ids)].sort();
}

/// One published interface version, with its definition and the registry's bytes.
function interfaceVersionQuery(id: string | null, version: string | null) {
  return queryOptions({
    queryKey: ["interface", id, version],
    queryFn: () => api.interfaceVersion(id ?? "", version ?? ""),
    enabled: id !== null && version !== null,
  });
}

export function useInterfaceVersion(id: string | null, version: string | null) {
  return useQuery(interfaceVersionQuery(id, version));
}

/// The form of one interface version, from the same read as `useInterfaceVersion`.
export function useInterfaceForm(id: string | null, version: string | null) {
  return useQuery({
    ...interfaceVersionQuery(id, version),
    select: (published) => interfaceForm(published.document),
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
  return useRefreshAfterIndexing(["ring"]);
}

/// A bunker owner's private notes, by the owner's derivation signature.
export function usePrivateNotes(owner: string, derivation: string) {
  return useQuery({
    queryKey: ["private-notes", owner],
    queryFn: () => api.privateNotes(owner, derivation),
    staleTime: 0,
  });
}

/// Reads the owner's private notes again once the indexer has read a transaction that just landed.
export function useRefreshPrivateNotes(owner: string) {
  return useRefreshAfterIndexing(["private-notes", owner]);
}

function useRefreshAfterIndexing(queryKey: QueryKey) {
  const client = useQueryClient();

  return () => {
    setTimeout(() => client.invalidateQueries({ queryKey }), INDEXER_LAG_MS);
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

// What the workspace shows: the interface and implementation that the person chose, and the intent
// and plan request that the form writes. `App` renders them.

import { useMemo, useState } from "react";

import type {
  Input,
  InterfaceDocument,
  ListedImplementation,
  ListedInterface,
  Registry,
  Wallet,
} from "@/api";
import { spendsFrom } from "@/bunker";
import {
  type FormValues,
  type IntentOptions,
  intentInputs,
  intentJson,
  type Output,
  planRequest,
} from "@/intent";
import { MINTS, VAULTS } from "@/known";
import type { Suggestion } from "@/labels";
import {
  useBunker,
  useConnectedWallet,
  useInterfaceForm,
  useMatches,
  useSuggestions,
} from "@/queries";

/// The interface that the page opens on, when the registry lists it with a version.
const FIRST_INTERFACE = "solana.org/token.transfer";

/// The interface that the person chose, else `FIRST_INTERFACE`, else the first one with a version.
export function useSelection(registry: Registry | undefined) {
  const [chosenInterface, setChosenInterface] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [showUnapproved, setShowUnapproved] = useState(false);

  const versioned = registry?.interfaces.filter((listed) => listed.shown !== null) ?? [];
  const selectedInterface =
    chosenInterface ??
    (versioned.find((listed) => listed.id === FIRST_INTERFACE) ?? versioned[0])?.address ??
    null;
  const listed = registry?.interfaces.find((entry) => entry.address === selectedInterface) ?? null;

  const selectInterface = (address: string, implementation: string | null) => {
    setChosenInterface(address);
    setPinned(implementation);
  };
  const selectImplementation = (implementation: ListedImplementation) => {
    const interfaceAddress = registry?.interfaces.find(
      (entry) => entry.id === implementation.interface
    )?.address;
    if (interfaceAddress !== undefined) selectInterface(interfaceAddress, implementation.id);
    if (!implementation.approved) setShowUnapproved(true);
  };

  return {
    selectedInterface,
    listed,
    pinned,
    setPinned,
    showUnapproved,
    setShowUnapproved,
    selectInterface,
    selectImplementation,
  };
}

/// What the form of `listed` holds, the implementations that fit it, and the plan request.
export function useIntentRequest(
  listed: ListedInterface | null,
  wallets: Wallet[],
  pinned: string | null,
  showUnapproved: boolean,
  options: IntentOptions,
  output: Output
) {
  const [edits, setEdits] = useState<Record<string, FormValues>>({});
  const [chosenFeePayer, setChosenFeePayer] = useState<string | null>(null);
  const interfaceId = listed?.id ?? null;
  const document = useInterfaceForm(interfaceId, listed?.shown ?? null).data ?? null;
  const suggestions = useSuggestions(document?.suggestions ?? null);

  // A new interface's form starts from defaults that work, and keeps what the user changed in it.
  const values = useMemo(
    () =>
      document === null
        ? {}
        : { ...defaults(document, wallets, suggestions), ...edits[interfaceId ?? ""] },
    [document, wallets, suggestions, edits, interfaceId]
  );

  const owner = useConnectedWallet()?.account.address ?? null;
  const bunker = useBunker().data ?? null;
  const vault = bunker?.vault ?? null;
  const viaBunker = vault !== null && spendsFrom(values, vault);
  const relay = viaBunker ? bunker?.relay : null;
  const feePayer = relay?.feePayer ?? chosenFeePayer ?? walletNamed(wallets, "alice");

  const matches = useMatches(
    interfaceId,
    listed?.shown ?? null,
    document === null
      ? null
      : {
          inputs: intentInputs(document, values),
          payers: { fee: feePayer, ...(viaBunker ? { rent: vault } : {}) },
          all: showUnapproved,
        }
  );
  const candidates = matches.data ?? null;
  const selected =
    candidates?.find((candidate) => candidate.id === pinned) ??
    candidates?.find((candidate) => candidate.status === "applies") ??
    null;

  const intent = useMemo(
    () =>
      listed === null || document === null
        ? {}
        : intentJson(listed, document, values, selected, options),
    [listed, document, values, selected, options]
  );
  const frozen = selected?.recipe === "remote transaction";
  const request = useMemo(() => {
    const planned = planRequest(intent, feePayer, frozen ? "transaction" : output);
    const viaBunker = owner !== null && vault !== null && spendsFrom(planned, vault);

    if (!viaBunker) return planned;

    const { payers: _payers, ...operation } = planned;

    return {
      ...operation,
      wallet: { address: vault, type: "bunker" },
      ...(relay
        ? { execution: { type: "relay", relay: "local-kora" } }
        : { payers: { fee: feePayer, rent: vault } }),
    };
  }, [intent, feePayer, frozen, output, owner, vault, relay]);

  const setValue = (name: string, value: string) =>
    setEdits((previous) => ({
      ...previous,
      [interfaceId ?? ""]: { ...previous[interfaceId ?? ""], [name]: value },
    }));

  return {
    document,
    suggestions,
    values,
    setValue,
    feePayer,
    setFeePayer: setChosenFeePayer,
    matches,
    candidates,
    selected,
    intent,
    request,
  };
}

function walletNamed(wallets: Wallet[], name: string): string {
  return wallets.find((wallet) => wallet.name === name)?.address ?? wallets[0]?.address ?? "";
}

/// A first intent that works: the connected wallet, else the treasury, sends one unit of USDC to bob,
/// or deposits it in a vault. An integer starts at 1. A stated intent, bytes and text start empty.
/// An input that the interface's suggestions offer starts at the same value when the list holds it.
function defaults(
  document: InterfaceDocument,
  wallets: Wallet[],
  suggestions: Suggestion[] | null
): FormValues {
  const mine = wallets.find((wallet) => wallet.mine === true);
  const suggested = (input: Input, known: string): string => {
    const offered = (suggestions ?? []).filter((entry) => entry.kind === input.labelKind);

    return (offered.find((entry) => entry.address === known) ?? offered[0])?.address ?? known;
  };
  const value = (input: Input): string => {
    if (input.optional) return "";
    if (input.type === "mint") return suggested(input, MINTS[1]?.address ?? "");
    if (input.type === "address" && (input.name === "vault" || input.labelKind === "vault"))
      return suggested(input, VAULTS[0]?.address ?? "");
    if (input.type === "address" && input.signer)
      return mine?.address ?? walletNamed(wallets, "treasury");
    if (input.type === "address") return walletNamed(wallets, "bob");
    if (/^u\d+$/.test(input.type)) return "1";

    return "";
  };

  return Object.fromEntries(document.inputs.map((input) => [input.name, value(input)]));
}

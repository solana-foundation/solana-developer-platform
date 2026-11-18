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
import { useBunker, useConnectedWallet, useInterfaceForm, useMatches } from "@/queries";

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

  // A builder cannot name its rent payer yet, so the treasury does not pay its own fees.
  const feePayer = chosenFeePayer ?? walletNamed(wallets, "alice");
  // A new interface's form starts from defaults that work, and keeps what the user changed in it.
  const values = useMemo(
    () =>
      document === null ? {} : { ...defaults(document, wallets), ...edits[interfaceId ?? ""] },
    [document, wallets, edits, interfaceId]
  );

  const matches = useMatches(
    interfaceId,
    listed?.shown ?? null,
    document === null
      ? null
      : { inputs: intentInputs(document, values), payers: { fee: feePayer }, all: showUnapproved }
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
        : intentJson(listed, document, values, selected, {
            ...options,
            allowUnapproved: selected?.approved === false,
          }),
    [listed, document, values, selected, options]
  );
  const frozen = selected?.recipe === "remote transaction";
  const owner = useConnectedWallet()?.account.address ?? null;
  const vault = useBunker().data?.vault ?? null;
  const request = useMemo(() => {
    const planned = planRequest(intent, feePayer, frozen ? "transaction" : output);
    const viaBunker = owner !== null && vault !== null && spendsFrom(planned, vault);

    // The bunker's vault is no key, so the bunker signs for it, and its owner signs the text.
    return viaBunker ? { ...planned, signer: { bunker: owner } } : planned;
  }, [intent, feePayer, frozen, output, owner, vault]);

  const setValue = (name: string, value: string) =>
    setEdits((previous) => ({
      ...previous,
      [interfaceId ?? ""]: { ...previous[interfaceId ?? ""], [name]: value },
    }));

  return {
    document,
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
function defaults(document: InterfaceDocument, wallets: Wallet[]): FormValues {
  const mine = wallets.find((wallet) => wallet.mine === true);
  const value = (input: Input): string => {
    if (input.optional) return "";
    if (input.type === "mint") return MINTS[1]?.address ?? "";
    if (input.type === "address" && input.name === "vault") return VAULTS[0]?.address ?? "";
    if (input.type === "address" && input.signer)
      return mine?.address ?? walletNamed(wallets, "treasury");
    if (input.type === "address") return walletNamed(wallets, "bob");
    if (/^u\d+$/.test(input.type)) return "1";

    return "";
  };

  return Object.fromEntries(document.inputs.map((input) => [input.name, value(input)]));
}

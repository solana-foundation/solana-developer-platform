"use client";

import { useCallback } from "react";
import { useSWRConfig } from "swr";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import { useDropDashboardReads } from "@/lib/use-drop-dashboard-reads";
import {
  type CounterpartyDirectory,
  fetchCounterpartyDirectoryFromBrowser,
} from "./counterparty-page.data";

/** The Contact list, read through the one key its page seeds. */
export function useCounterpartyDirectory(): DashboardRead<CounterpartyDirectory> {
  return useDashboardRead(
    paymentsQueryKeys.counterpartyDirectory(),
    fetchCounterpartyDirectoryFromBrowser,
    {}
  );
}

/** Where the Contact list is when a contact is created or deleted. */
type DirectoryPlacement = "on_screen" | "off_screen";

/**
 * After a contact is created or deleted, the Contact list and the contacts the Pay, Deposit and
 * schedule pickers share are read again. The pickers are never on screen beside these writes,
 * so their contacts are dropped; the Contact list revalidates in place when it is on screen
 * and is dropped when it is not.
 */
export function useContactsChanged(): (directory: DirectoryPlacement) => Promise<void> {
  const { mutate } = useSWRConfig();
  const drop = useDropDashboardReads();
  return useCallback(
    async (directory) => {
      const dropPickerContacts = drop(paymentsQueryKeys.isActionCounterpartiesKey);
      switch (directory) {
        case "on_screen":
          await Promise.all([
            mutate(paymentsQueryKeys.counterpartyDirectory()),
            dropPickerContacts,
          ]);
          return;
        case "off_screen":
          await Promise.all([
            drop(paymentsQueryKeys.isCounterpartyDirectoryKey),
            dropPickerContacts,
          ]);
          return;
        default:
          return directory satisfies never;
      }
    },
    [mutate, drop]
  );
}

"use client";

import { useCallback } from "react";
import { useSWRConfig } from "swr";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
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
 * schedule pickers share are read again. A revalidation reaches only a key's mounted readers, so
 * a list off screen is dropped instead: its next reader starts from a fresh read, never from
 * this session's cached one. The list on screen revalidates in place and keeps its rows.
 */
export function useContactsChanged(): (directory: DirectoryPlacement) => Promise<void> {
  const { mutate } = useSWRConfig();
  return useCallback(
    async (directory) => {
      const dropPickerContacts = mutate(paymentsQueryKeys.actionCounterparties(), undefined, {
        revalidate: false,
      });
      switch (directory) {
        case "on_screen":
          await Promise.all([
            mutate(paymentsQueryKeys.counterpartyDirectory()),
            dropPickerContacts,
          ]);
          return;
        case "off_screen":
          await Promise.all([
            mutate(paymentsQueryKeys.counterpartyDirectory(), undefined, { revalidate: false }),
            dropPickerContacts,
          ]);
          return;
        default:
          return directory satisfies never;
      }
    },
    [mutate]
  );
}

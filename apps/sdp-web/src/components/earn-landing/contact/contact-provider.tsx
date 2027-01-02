"use client";

import { type ReactNode, useMemo, useState } from "react";
import { ContactContext, type ContactState, loadForm } from "./contact-context";

/** Holds which face the page's contact card shows, so a link elsewhere on the page can open it. */
export function ContactProvider({ children }: { children: ReactNode }) {
  const [card, turnTo] = useState<ContactState>({ face: "ask", Form: null, focusAfterMs: null });
  const contact = useMemo(
    () => ({
      card,
      turnTo,
      openForm: (focusAfterMs: number) => {
        // Not React.lazy: it keeps a load that failed, and throws it at the whole page.
        loadForm().then(
          (Form) => turnTo({ face: "form", Form, focusAfterMs }),
          () => undefined
        );
      },
    }),
    [card]
  );

  return <ContactContext.Provider value={contact}>{children}</ContactContext.Provider>;
}

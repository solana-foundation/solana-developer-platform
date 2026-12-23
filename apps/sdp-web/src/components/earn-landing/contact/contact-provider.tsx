"use client";

import { type ReactNode, useMemo, useState } from "react";
import { ContactContext, type ContactFace } from "./contact-context";

/** Holds which face the page's contact card shows, so a link elsewhere on the page can open it. */
export function ContactProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ face: ContactFace; focusAfterMs: number | null }>({
    face: "ask",
    focusAfterMs: null,
  });
  const contact = useMemo(
    () => ({
      ...state,
      turnTo: (face: ContactFace, focusAfterMs: number) => setState({ face, focusAfterMs }),
    }),
    [state]
  );

  return <ContactContext.Provider value={contact}>{children}</ContactContext.Provider>;
}

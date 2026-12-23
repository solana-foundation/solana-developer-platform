"use client";

import { type ReactNode, useMemo, useState } from "react";
import { ContactContext, type ContactFace, type ContactState, loadForm } from "./contact-context";

/** Holds which face the page's contact card shows, so a link elsewhere on the page can open it. */
export function ContactProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ContactState>({ face: "ask", focusAfterMs: null, Form: null });
  const contact = useMemo(
    () => ({
      ...state,
      turnTo: (face: ContactFace, focusAfterMs: number) => {
        const turn = (Form: ContactState["Form"]) => setState({ face, focusAfterMs, Form });
        // Not React.lazy: it keeps a load that failed, and throws it at the whole page.
        if (face === "form") loadForm().then(turn, () => undefined);
        else turn(state.Form);
      },
    }),
    [state]
  );

  return <ContactContext.Provider value={contact}>{children}</ContactContext.Provider>;
}

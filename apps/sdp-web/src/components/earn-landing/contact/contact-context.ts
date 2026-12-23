import { createContext, useContext } from "react";
import type { ContactForm } from "./contact-form";

/** The contact card's id, which the links down to it point at. */
export const CONTACT_CARD_ID = "talk";

/** The contact card's three faces: the offer, the fields, and the thanks. */
export type ContactFace = "ask" | "form" | "done";

/** When a face takes the focus: once the card has turned, or once the page has glided to it. */
export const FOCUS_AFTER_TURN_MS = 280;
export const FOCUS_AFTER_GLIDE_MS = 900;

/** The card's fields and what checks them, apart from the page: most readers never open them. */
export const loadForm = () => import("./contact-form").then((form) => form.ContactForm);

export type ContactState = {
  face: ContactFace;
  /** When the face showing takes the focus, or null while nobody has turned the card. */
  focusAfterMs: number | null;
  /** The card's fields, once a turn to them has loaded them. */
  Form: typeof ContactForm | null;
};

type Contact = ContactState & {
  /** Turns the card. To its fields once they have loaded; if they can't, it stays as it is. */
  turnTo: (face: ContactFace, focusAfterMs: number) => void;
};

export const ContactContext = createContext<Contact | null>(null);

/**
 * The page's one contact card, for its links, itself and whatever makes room for it.
 *
 * @returns The face it shows and the way to turn it.
 * @throws Outside a `ContactProvider`.
 */
export function useContact(): Contact {
  const contact = useContext(ContactContext);
  if (!contact) throw new Error("useContact must be used within ContactProvider");
  return contact;
}

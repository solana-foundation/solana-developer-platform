import { createContext, useContext } from "react";
import type { ContactForm } from "./contact-form";

/** The contact card's id, which the links down to it point at. */
export const CONTACT_CARD_ID = "talk";

/** When a face takes the focus: once the card has turned, or once the page has glided to it. */
export const FOCUS_AFTER_TURN_MS = 280;
export const FOCUS_AFTER_GLIDE_MS = 900;

/** The card's fields and what checks them, apart from the page: most readers never open them. */
export const loadForm = () => import("./contact-form").then((form) => form.ContactForm);

type Form = typeof ContactForm;

/**
 * The face the contact card shows: the offer, the fields, or the thanks. The fields stay on their
 * side of the card once they have loaded, so a face the card turns to from them brings them along.
 */
export type ContactState =
  /** `focusAfterMs` is null until the card has turned back to its offer. */
  | { face: "ask"; Form: Form | null; focusAfterMs: number | null }
  | { face: "form"; Form: Form; focusAfterMs: number }
  | { face: "done"; Form: Form; focusAfterMs: number; sentTo: string };

type Contact = {
  card: ContactState;
  turnTo: (card: ContactState) => void;
  /** Turns the card to its fields once they have loaded. If they can't, it stays as it is. */
  openForm: (focusAfterMs: number) => void;
};

export const ContactContext = createContext<Contact | null>(null);

/**
 * The page's one contact card, for its links and itself.
 *
 * @returns The face it shows and the ways to turn it.
 * @throws Outside a `ContactProvider`.
 */
export function useContact(): Contact {
  const contact = useContext(ContactContext);
  if (!contact) throw new Error("useContact must be used within ContactProvider");
  return contact;
}

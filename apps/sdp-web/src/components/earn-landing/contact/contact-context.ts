import { createContext, useContext } from "react";

/** The contact card's id, which the links down to it point at. */
export const CONTACT_CARD_ID = "talk";

/** The contact card's three faces: the offer, the fields, and the thanks. */
export type ContactFace = "ask" | "form" | "done";

/** When a face takes the focus: once the card has turned, or once the page has glided to it. */
export const FOCUS_AFTER_TURN_MS = 280;
export const FOCUS_AFTER_GLIDE_MS = 900;

type Contact = {
  face: ContactFace;
  /** When the face showing takes the focus, or null while nobody has turned the card. */
  focusAfterMs: number | null;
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

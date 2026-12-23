"use client";

import type { ReactNode } from "react";
import { CONTACT_CARD_ID, FOCUS_AFTER_GLIDE_MS, useContact } from "./contact-context";

/** A link down to the contact card. */
export function ContactLink({
  openForm = false,
  className,
  children,
}: {
  /** The reader finds the fields already open. */
  openForm?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { face, turnTo } = useContact();

  return (
    <a
      href={`#${CONTACT_CARD_ID}`}
      className={className}
      onClick={() => {
        if (openForm && face === "ask") turnTo("form", FOCUS_AFTER_GLIDE_MS);
      }}
    >
      {children}
    </a>
  );
}

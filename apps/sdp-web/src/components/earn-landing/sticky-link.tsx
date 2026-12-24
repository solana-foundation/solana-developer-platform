"use client";

import { cn } from "@sdp/ui/cn";
import { useEffect, useState } from "react";
import { externalLinkProps, type SignupLink } from "@/components/homepage/homepage-links";
import { CONTACT_CARD_ID } from "./contact/contact-context";
import page from "./earn-landing.module.css";
import styles from "./sticky-link.module.css";

/**
 * The blocks it makes way for: those with a way in of their own (the first screen's buttons, the
 * close, the footer), and the contact card, whose fields it would cover.
 */
const MAKES_WAY_FOR = `[data-hero-cta], #${CONTACT_CARD_ID}, #start, footer`;

/** On a phone or a tablet, the way into the sandbox at the foot of the screen. */
export function StickyLink({ link }: { link: SignupLink }) {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const onScreen = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) onScreen.add(target);
        else onScreen.delete(target);
      }
      setShown(onScreen.size === 0);
    });
    for (const block of document.querySelectorAll(MAKES_WAY_FOR)) observer.observe(block);
    return () => observer.disconnect();
  }, []);

  return (
    <a
      className={cn(page.button, styles.sticky)}
      href={link.href}
      data-shown={shown}
      {...externalLinkProps(link.external)}
    >
      {link.label}
    </a>
  );
}

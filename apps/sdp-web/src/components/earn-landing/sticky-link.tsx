"use client";

import { cn } from "@sdp/ui/cn";
import { useEffect, useState } from "react";
import { externalLinkProps, type SignupLink } from "@/components/homepage/homepage-links";
import { useContact } from "./contact/contact-context";
import page from "./earn-landing.module.css";
import styles from "./sticky-link.module.css";

/** The blocks with a way in of their own: the first screen's buttons, the close and the footer. */
const OWN_WAY_IN = "[data-hero-cta], #start, footer";

/**
 * On a phone or a tablet, the way into the sandbox at the foot of the screen, there whenever no
 * other one is and nobody is filling in the contact card.
 */
export function StickyLink({ link }: { link: SignupLink }) {
  const { face } = useContact();
  const [alone, setAlone] = useState(false);
  const shown = alone && face !== "form";

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const onScreen = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) onScreen.add(target);
        else onScreen.delete(target);
      }
      setAlone(onScreen.size === 0);
    });
    for (const block of document.querySelectorAll(OWN_WAY_IN)) observer.observe(block);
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

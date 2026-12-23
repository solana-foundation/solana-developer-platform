"use client";

import { cn } from "@sdp/ui/cn";
import { type RefObject, useEffect, useRef } from "react";
import shared from "@/components/homepage/homepage.module.css";
import { externalLinkProps, type SignupLink } from "@/components/homepage/homepage-links";
import styles from "./nav.module.css";
import { isOwnMenuKey, WIDE_QUERY } from "./nav-panels";
import type { NavLink } from "./nav-types";

/** How long after the one before it each link comes in, where the menu animates (`glass`). */
const LINK_STEP_MS = 45;

/**
 * The phone menu: the page while it is open. It takes focus, holds the page still (scroll lock on
 * the root element) and makes the rest of the homepage inert; Escape, a link, or the page growing
 * past the burger close it, and focus goes back to the burger.
 */
export function MobileMenu({
  id,
  open,
  onClose,
  navRoot,
  label,
  links,
  signInLabel,
  signInHref,
  signup,
  signedIn = false,
}: {
  id: string;
  open: boolean;
  onClose: (returnFocus: boolean) => void;
  navRoot: RefObject<HTMLElement | null>;
  label: string;
  links: NavLink[];
  signInLabel: string;
  signInHref: string;
  signup: SignupLink;
  signedIn?: boolean;
}) {
  const menuRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const html = document.documentElement;
    const previousOverflow = html.style.overflow;
    html.style.overflow = "hidden";

    // Everything on the homepage but the nav (the main content, the footer) leaves the tab order.
    const siblings = Array.from(navRoot.current?.parentElement?.children ?? []).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el !== navRoot.current && !el.inert
    );
    for (const el of siblings) el.inert = true;

    menuRef.current?.querySelector<HTMLElement>("a[href]")?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isOwnMenuKey(event)) onClose(true);
    };
    document.addEventListener("keydown", onKeyDown);

    const wide = window.matchMedia?.(WIDE_QUERY);
    const onWide = (event: MediaQueryListEvent) => {
      if (event.matches) onClose(false);
    };
    wide?.addEventListener("change", onWide);

    return () => {
      html.style.overflow = previousOverflow;
      for (const el of siblings) el.inert = false;
      document.removeEventListener("keydown", onKeyDown);
      wide?.removeEventListener("change", onWide);
    };
  }, [open, onClose, navRoot]);

  return (
    <nav
      ref={menuRef}
      id={id}
      className={styles.mobile}
      data-open={open}
      aria-label={label}
      hidden={!open}
    >
      {links.map((link, index) => (
        <a
          key={link.label}
          className={styles.mobileLink}
          style={{ animationDelay: `${index * LINK_STEP_MS}ms` }}
          href={link.href}
          {...externalLinkProps(link.external)}
          aria-label={link.ariaLabel}
          aria-current={link.current ? "page" : undefined}
          onClick={() => onClose(true)}
        >
          {link.label}
        </a>
      ))}
      <div className={styles.mobileCta}>
        {signedIn ? null : (
          <a
            className={cn(shared.btn, shared.btnLine, shared.btnLg)}
            href={signInHref}
            onClick={() => onClose(true)}
          >
            {signInLabel}
          </a>
        )}
        <a
          className={cn(shared.btn, shared.btnFill, shared.btnLg)}
          href={signup.href}
          {...externalLinkProps(signup.external)}
          onClick={() => onClose(true)}
        >
          {signup.label}
        </a>
      </div>
    </nav>
  );
}

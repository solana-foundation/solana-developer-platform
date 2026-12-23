"use client";

import { cn } from "@sdp/ui/cn";
import { useEffect, useRef, useState } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { useTranslations } from "@/i18n/provider";
import styles from "./contact.module.css";
import { CONTACT_CARD_ID, FOCUS_AFTER_TURN_MS, useContact } from "./contact-context";
import { ContactForm } from "./contact-form";

/** The way to the team: a card that turns from the offer to its fields, and then to the thanks. */
export function ContactCard() {
  const t = useTranslations();
  const { face, focusAfterMs, turnTo } = useContact();
  const [sentTo, setSentTo] = useState("");
  const open = useRef<HTMLButtonElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const thanks = useRef<HTMLDivElement>(null);

  // The control that turned the card is on its hidden side now, so the new face takes the focus.
  useEffect(() => {
    if (focusAfterMs === null) return;
    const target = { ask: open, form: firstField, done: thanks }[face];
    const timer = window.setTimeout(
      () => target.current?.focus({ preventScroll: true }),
      focusAfterMs
    );
    return () => window.clearTimeout(timer);
  }, [face, focusAfterMs]);

  return (
    <div id={CONTACT_CARD_ID} className={cn(page.night, styles.card)}>
      <div className={cn(styles.face, styles.ask)} data-current={face === "ask"}>
        <h3>{t("EarnLanding.contact.title")}</h3>
        <p className={page.text}>{t("EarnLanding.contact.body")}</p>
        <button
          ref={open}
          type="button"
          className={cn(page.button, styles.go)}
          onClick={() => turnTo("form", FOCUS_AFTER_TURN_MS)}
        >
          {t("EarnLanding.contact.open")}
        </button>
      </div>
      <div className={styles.face} data-current={face === "form"}>
        <ContactForm
          firstField={firstField}
          onSent={(email) => {
            setSentTo(email);
            turnTo("done", FOCUS_AFTER_TURN_MS);
          }}
          onBack={() => turnTo("ask", FOCUS_AFTER_TURN_MS)}
        />
      </div>
      <div ref={thanks} className={styles.face} data-current={face === "done"} tabIndex={-1}>
        <h3>{t("EarnLanding.contact.done.title")}</h3>
        <p className={page.text}>
          {t("EarnLanding.contact.done.before")} <b>{sentTo}</b>{" "}
          {t("EarnLanding.contact.done.after")}
        </p>
      </div>
    </div>
  );
}

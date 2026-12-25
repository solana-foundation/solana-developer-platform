"use client";

import { cn } from "@sdp/ui/cn";
import { useEffect, useRef } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { useLoops } from "@/components/homepage/start/loop-gate";
import { usePublicTranslations } from "@/i18n/provider";
import { useNearScreen } from "@/lib/use-scene-active";
import styles from "./contact.module.css";
import { CONTACT_CARD_ID, FOCUS_AFTER_TURN_MS, loadForm, useContact } from "./contact-context";

/** The way to the team: a card that turns from the offer to its fields, and then to the thanks. */
export function ContactCard() {
  const t = usePublicTranslations();
  const contact = useContact();
  const { face, Form, focusAfterMs } = contact.card;
  const card = useRef<HTMLDivElement>(null);
  const near = useNearScreen(card);
  const loops = useLoops(card);
  const open = useRef<HTMLButtonElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const thanks = useRef<HTMLDivElement>(null);

  // Loaded ahead, so the card turns at once. If that fails, the turn tries again.
  useEffect(() => {
    if (near) loadForm().catch(() => undefined);
  }, [near]);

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
    <div ref={card} id={CONTACT_CARD_ID} className={cn(page.night, styles.card)} data-loops={loops}>
      <div className={cn(styles.face, styles.ask)} data-current={face === "ask"}>
        <h3>{t("EarnLanding.contact.title")}</h3>
        <p className={page.text}>{t("EarnLanding.contact.body")}</p>
        <button
          ref={open}
          type="button"
          className={cn(page.button, styles.go)}
          onClick={() => contact.openForm(FOCUS_AFTER_TURN_MS)}
        >
          <span className={styles.ring} />
          {t("EarnLanding.contact.open")}
        </button>
      </div>
      <div className={styles.face} data-current={face === "form"}>
        {Form ? (
          <Form
            firstField={firstField}
            onSent={(sentTo) =>
              contact.turnTo({ face: "done", Form, focusAfterMs: FOCUS_AFTER_TURN_MS, sentTo })
            }
            onBack={() => contact.turnTo({ face: "ask", Form, focusAfterMs: FOCUS_AFTER_TURN_MS })}
          />
        ) : null}
      </div>
      <div ref={thanks} className={styles.face} data-current={face === "done"} tabIndex={-1}>
        <h3>{t("EarnLanding.contact.done.title")}</h3>
        <p className={page.text}>
          {t("EarnLanding.contact.done.before")}{" "}
          <b>{contact.card.face === "done" ? contact.card.sentTo : null}</b>{" "}
          {t("EarnLanding.contact.done.after")}
        </p>
      </div>
    </div>
  );
}

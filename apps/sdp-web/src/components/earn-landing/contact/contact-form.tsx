"use client";

import { cn } from "@sdp/ui/cn";
import { type ComponentProps, type RefObject, useId, useRef, useState } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { usePublicTranslations } from "@/i18n/provider";
import { useZodForm } from "@/lib/use-zod-form";
import styles from "./contact.module.css";
import { CONTACT_SCHEMA, sendContactRequest } from "./contact-request";

function Field({ label, className, ...input }: { label: string } & ComponentProps<"input">) {
  return (
    <label className={className}>
      <span>{label}</span>
      <input {...input} />
    </label>
  );
}

/**
 * Where a request stands. It is `incomplete` until the last marked field is put right, and stays
 * `sending` once the team has it, while the card turns to its thanks.
 */
type Status = "editing" | "incomplete" | "sending" | "failed";

/** What the line under the fields says at each status, if anything. */
function statusLine(status: Status) {
  switch (status) {
    case "editing":
    case "sending":
      return null;
    case "incomplete":
      return "EarnLanding.contact.form.incomplete";
    case "failed":
      return "EarnLanding.contact.form.failed";
    default: {
      const exhaustive: never = status;
      throw new Error(`Unknown contact request status: ${exhaustive}`);
    }
  }
}

/** The contact card's fields. One line under them says what is missing or that a send failed. */
export function ContactForm({
  firstField,
  onSent,
  onBack,
}: {
  firstField: RefObject<HTMLInputElement | null>;
  onSent: (email: string) => void;
  onBack: () => void;
}) {
  const t = usePublicTranslations();
  const form = useZodForm(CONTACT_SCHEMA, { name: "", company: "", email: "" });
  const [status, setStatus] = useState<Status>("editing");
  const element = useRef<HTMLFormElement>(null);
  const errorId = useId();

  const sending = status === "sending";
  const line = statusLine(status);

  const submit = async () => {
    const parsed = form.validate();
    if (!parsed.ok) {
      setStatus("incomplete");
      // The errors render before the next frame, which is when the first marked field exists.
      requestAnimationFrame(() =>
        element.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus()
      );
      return;
    }
    setStatus("sending");
    if (await sendContactRequest(parsed.data)) onSent(parsed.data.email);
    else setStatus("failed");
  };

  type FieldName = keyof typeof form.values;

  const edit = (name: FieldName, value: string) => {
    form.setField(name, value);
    const othersMarked = Object.keys(form.errors).some((marked) => marked !== name);
    if (status === "incomplete" && !othersMarked) setStatus("editing");
  };

  const field = (name: FieldName) => ({
    name,
    label: t(`EarnLanding.contact.form.${name}`),
    value: form.values[name],
    onChange: (event: { target: HTMLInputElement }) => edit(name, event.target.value),
    disabled: sending,
    "aria-invalid": form.errors[name] !== undefined,
    "aria-describedby": form.errors[name] === undefined ? undefined : errorId,
  });

  return (
    // react-doctor-disable-next-line react-doctor/no-prevent-default -- the card's code brings the form, so there is none without JavaScript
    <form
      ref={element}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !sending) onBack();
      }}
    >
      <h3 className={page.itemTitle}>{t("EarnLanding.contact.form.title")}</h3>
      <div className={styles.fields}>
        <Field ref={firstField} type="text" autoComplete="name" {...field("name")} />
        <Field type="text" autoComplete="organization" {...field("company")} />
        <Field
          className={styles.wide}
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={t("EarnLanding.contact.form.emailPlaceholder")}
          {...field("email")}
        />
      </div>
      {line ? (
        <p id={errorId} role="alert" className={cn(page.text, styles.error)}>
          {t(line)}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="submit" className={cn(page.button, styles.go)} disabled={sending}>
          <span className={styles.ring} />
          {t("EarnLanding.contact.form.send")}
        </button>
        <button type="button" className={styles.back} disabled={sending} onClick={onBack}>
          {t("EarnLanding.contact.form.back")}
        </button>
      </div>
    </form>
  );
}

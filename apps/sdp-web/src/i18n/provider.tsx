"use client";

import { UiI18nProvider, type UiTranslate } from "@sdp/ui/i18n";
import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import type { AppLocale } from "@/i18n/config";
import type { MessageKey, Messages } from "@/i18n/messages";
import {
  joinMessages,
  type PublicMessageKey,
  type PublicMessages,
  type SessionMessages,
} from "@/i18n/public-messages";
import { type TranslationValues, translate } from "@/i18n/translate";

type I18nContextValue = {
  locale: AppLocale;
  /** The whole catalog under the `(session)` layout, its public part on every other page. */
  messages: Messages | PublicMessages;
};

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  children,
  locale,
  messages,
}: I18nContextValue & { children: ReactNode }) {
  const value = useMemo(() => ({ locale, messages }), [locale, messages]);
  // The @sdp/ui primitives read their built-in labels (close, pagination, pickers) from this
  // catalog through their own provider, so every tree with the app's translations has theirs.
  const translateUi = useCallback<UiTranslate>(
    (key, values) => translate(messages, key, values),
    [messages]
  );
  return (
    <I18nContext.Provider value={value}>
      <UiI18nProvider locale={locale} translate={translateUi}>
        {children}
      </UiI18nProvider>
    </I18nContext.Provider>
  );
}

/**
 * The `(session)` layout's provider. It is sent only what the root layout has not sent yet, and
 * gives the pages under it the whole catalog.
 */
export function SessionI18nProvider({
  children,
  messages,
}: {
  children: ReactNode;
  messages: SessionMessages;
}) {
  const root = useContext(I18nContext);
  if (!root) throw new Error("SessionI18nProvider must be used within I18nProvider");

  const whole = useMemo(() => joinMessages(root.messages, messages), [root.messages, messages]);
  return (
    <I18nProvider locale={root.locale} messages={whole}>
      {children}
    </I18nProvider>
  );
}

export function useLocale(): AppLocale {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useLocale must be used within I18nProvider");
  return context.locale;
}

export function useTranslations() {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useTranslations must be used within I18nProvider");

  return useMemo(
    () => (key: MessageKey, values?: TranslationValues) => translate(context.messages, key, values),
    [context.messages]
  );
}

/**
 * `useTranslations` for a public page's browser code, which is sent only `publicMessages`: a key
 * outside them does not compile.
 */
export const usePublicTranslations: () => (
  key: PublicMessageKey,
  values?: TranslationValues
) => string = useTranslations;

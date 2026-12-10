import type { ReactNode } from "react";
import { getMessages, type MessageKey } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { type TranslationValues, translate } from "@/i18n/translate";

/** The real `I18nProvider` with the English catalog; pass as `render`'s `wrapper` or wrap a tree. */
export function EnglishI18n({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en" messages={getMessages("en")}>
      {children}
    </I18nProvider>
  );
}

/** `useTranslations()`'s function over the English catalog, for code that takes `t` outside React. */
export function translateEnglish(key: MessageKey, values?: TranslationValues): string {
  return translate(getMessages("en"), key, values);
}

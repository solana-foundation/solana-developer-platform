import type { ReactNode } from "react";
import type { AppLocale } from "@/i18n/config";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";

/**
 * The one provider every markets test mounts around the component under
 * test: the production messages, in locale "en". A test that asserts copy
 * asserts what the app actually ships, so that pair is spelled once here
 * rather than once per render call in every test file. Another `locale`
 * keeps the English copy and reads and writes numbers as that language does.
 */
export function EnglishTestI18n({
  children,
  locale = "en",
}: {
  children: ReactNode;
  locale?: AppLocale;
}) {
  return (
    <I18nProvider locale={locale} messages={getMessages("en")}>
      {children}
    </I18nProvider>
  );
}

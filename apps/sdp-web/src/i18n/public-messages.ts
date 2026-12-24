import type { Messages } from "@/i18n/messages";
import type { MessageKeyFor } from "@/i18n/translate";

/**
 * The part of the catalog a public page's browser code reads: the landing pages' copy and the
 * labels of the language picker and `@sdp/ui`. The root layout sends every page this much, and
 * the `(session)` layout the rest, so a visitor does not download the dashboard's copy (100 KB
 * compressed) before the page first paints.
 */
export function publicMessages({ EarnLanding, Homepage, Shared }: Messages) {
  const { language, chooseLanguage } = Shared.dashboardShell;
  return {
    EarnLanding,
    Homepage,
    Shared: {
      SharedComponents: Shared.SharedComponents,
      dashboardShell: { language, chooseLanguage },
    },
  };
}

export type PublicMessages = ReturnType<typeof publicMessages>;

/** A key of the text every page is sent. */
export type PublicMessageKey = MessageKeyFor<PublicMessages>;

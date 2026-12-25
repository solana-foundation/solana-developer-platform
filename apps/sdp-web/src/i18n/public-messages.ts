import type { Messages } from "@/i18n/messages";
import type { MessageKeyFor } from "@/i18n/translate";

/*
 * The catalog goes to the browser in two parts, neither twice: the root layout sends every page
 * `publicMessages`, and the `(session)` layout adds `sessionMessages`.
 */

/**
 * The part of the catalog a public page's browser code reads: the landing pages' copy and the
 * labels of the language picker and `@sdp/ui`. A visitor does not download the dashboard's copy
 * (100 KB compressed) before the page first paints.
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

/** The rest of the catalog: all that `publicMessages` leaves out. */
export function sessionMessages({ EarnLanding, Homepage, Shared, ...rest }: Messages) {
  const { SharedComponents, dashboardShell, ...shared } = Shared;
  const { language, chooseLanguage, ...shell } = dashboardShell;
  return { ...rest, Shared: { ...shared, dashboardShell: shell } };
}

export type SessionMessages = ReturnType<typeof sessionMessages>;

/** The whole catalog, from its two parts. */
export function joinMessages(shared: PublicMessages, session: SessionMessages): Messages {
  return {
    ...shared,
    ...session,
    Shared: {
      ...shared.Shared,
      ...session.Shared,
      dashboardShell: { ...shared.Shared.dashboardShell, ...session.Shared.dashboardShell },
    },
  };
}

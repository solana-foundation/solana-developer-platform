import { getTranslations } from "@/i18n/server";
import type { HomepageLinks } from "./homepage-links";
import { Close } from "./start/close";

/** The homepage's close: the last headline, the Solana mark in light, and the sign-up door. */
export async function StartSection({ links }: { links: HomepageLinks }) {
  const t = await getTranslations();

  return (
    <Close
      look="home"
      title={{
        before: t("Homepage.start.titleBefore"),
        highlight: t("Homepage.start.titleHighlight"),
        after: t("Homepage.start.titleAfter"),
      }}
      sub={t("Homepage.start.sub")}
      door={
        links.sandbox.external
          ? links.sandbox
          : { ...links.sandbox, label: t("Homepage.start.openSandbox") }
      }
      // the note promises devnet keys, which the waitlist cannot give
      doorNote={links.sandbox.external || links.signedIn ? undefined : t("Homepage.start.doorNote")}
    />
  );
}

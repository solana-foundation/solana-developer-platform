import { auth } from "@clerk/nextjs/server";
import { betaLabel, homepageOpenSignup, sandboxOnBeta } from "@/flags";
import { getTranslations } from "@/i18n/server";
import { type HomepageLinks, resolveHomepageLinks } from "./homepage-links";

/**
 * What a public page asks for before it renders, in one round: its links into the product for this
 * visitor and deployment, and the badge beside the wordmark (Beta on the hosted sandbox).
 */
export async function loadSite(): Promise<{ links: HomepageLinks; brandBadge: string | null }> {
  const [t, openSignup, hostedSandbox, beta, { userId }] = await Promise.all([
    getTranslations(),
    homepageOpenSignup(),
    sandboxOnBeta(),
    betaLabel(),
    auth(),
  ]);
  return {
    links: resolveHomepageLinks({
      signedIn: Boolean(userId),
      openSignup,
      hostedSandbox,
      createAccountLabel: t("Homepage.cta.createAccount"),
      joinWaitlistLabel: t("Homepage.cta.joinWaitlist"),
      dashboardLabel: t("Homepage.cta.dashboard"),
      trySandboxLabel: t("Homepage.cta.trySandbox"),
    }),
    brandBadge: beta ? t("Shared.authShell.beta") : null,
  };
}

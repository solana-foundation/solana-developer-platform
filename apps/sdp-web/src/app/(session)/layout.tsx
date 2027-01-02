import { ClerkProvider } from "@clerk/nextjs";
import { ui } from "@clerk/ui";
import type { ReactNode } from "react";
import { AppToaster } from "@/components/app-toaster";
import { LegacyDashboardCachePurge } from "@/components/legacy-dashboard-cache-purge";
import { SessionI18nProvider } from "@/i18n/provider";
import { sessionMessages } from "@/i18n/public-messages";
import { getI18nRequest, getTranslations } from "@/i18n/server";
import { SIGN_IN_PATH, SIGN_IN_REDIRECT_ORIGINS, SIGN_UP_PATH } from "@/lib/clerk-config";

// `dynamic` hands the request's auth to the client as initial state, so `useAuth()` is loaded on
// the server render and the first client render instead of after clerk-js boots. Clerk reads the
// native --clerk-* variables declared in sdp-theme.css, which keeps its first paint in step with
// the pre-hydration root theme class.
export default async function SessionLayout({ children }: { children: ReactNode }) {
  const [{ messages }, t] = await Promise.all([getI18nRequest(), getTranslations()]);

  return (
    <ClerkProvider
      dynamic
      ui={ui}
      prefetchUI={false}
      appearance={{
        cssLayerName: "clerk",
        elements: {
          socialButtonsProviderIcon__github: {
            filter: "var(--sdp-clerk-provider-icon-filter)",
          },
        },
      }}
      localization={{
        formFieldInputPlaceholder__emailAddress: t("Shared.authShell.emailPlaceholder"),
        formFieldInputPlaceholder__password: "",
        formFieldInputPlaceholder__signUpPassword: "",
        signIn: {
          forgotPasswordAlternativeMethods: { title: t("Shared.authShell.forgotPasswordTitle") },
        },
      }}
      signInUrl={SIGN_IN_PATH}
      signUpUrl={SIGN_UP_PATH}
      signInFallbackRedirectUrl="/dashboard"
      signUpFallbackRedirectUrl="/dashboard"
      allowedRedirectOrigins={SIGN_IN_REDIRECT_ORIGINS}
      afterSignOutUrl={SIGN_IN_PATH}
    >
      <SessionI18nProvider messages={sessionMessages(messages)}>
        <LegacyDashboardCachePurge />
        {children}
        <AppToaster />
      </SessionI18nProvider>
    </ClerkProvider>
  );
}

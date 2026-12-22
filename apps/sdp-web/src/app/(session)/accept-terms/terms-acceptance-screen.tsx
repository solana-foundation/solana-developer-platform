import { SDP_TERMS_PATH } from "@sdp/types/site";
import { Button } from "@sdp/ui/button";
import { z } from "zod";
import { AccountActions } from "@/components/account-actions";
import { SdpProductLockup } from "@/components/auth-page-shell";
import { betaLabel } from "@/flags";
import { getTranslations } from "@/i18n/server";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import {
  createOrgSdpApiClient,
  requestMemberRole,
  requestOrganizationOwingTerms,
} from "@/lib/sdp-api";
import { CheckTermsAgainButton, TermsAcceptanceForm } from "./terms-acceptance-form";

const organizationNameSchema = z.object({ name: z.string() });

/**
 * The whole screen while the organization has not accepted the current Terms of Use: an admin
 * reads and accepts them, anyone else is told to ask one. The only ways off it are accepting,
 * another organization, and signing out. The dashboard layout renders it in place of the page the
 * URL names, so accepting continues to that page.
 */
export async function TermsAcceptanceScreen() {
  const [t, beta, role, organizationId, client] = await Promise.all([
    getTranslations(),
    betaLabel(),
    requestMemberRole(),
    requestOrganizationOwingTerms(),
    createOrgSdpApiClient(),
  ]);
  if (organizationId === null) {
    throw new Error("The terms screen renders only while the organization owes an acceptance");
  }
  const organization = organizationNameSchema.parse(
    await client.fetch<unknown>(`/v1/organizations/${encodeURIComponent(organizationId)}`)
  ).name;
  const canAccept = resolveDashboardAccess(role).capabilities.canManageOrgSettings;

  return (
    <main className="flex min-h-dvh flex-col bg-surface px-4 pb-10 sm:px-6">
      <div className="flex h-18 items-center justify-between gap-4">
        <SdpProductLockup
          productName={t("Shared.authShell.productName")}
          betaLabel={beta ? t("Shared.authShell.beta") : null}
        />
        <AccountActions />
      </div>
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 pt-6 sm:pt-12">
        <div className="flex flex-col gap-3">
          <h1 className="text-3xl font-medium tracking-tight text-primary">
            {canAccept
              ? t("Shared.termsAcceptance.title")
              : t("Shared.termsAcceptance.askAdminTitle")}
          </h1>
          <p className="text-body text-secondary">
            {canAccept
              ? t("Shared.termsAcceptance.body", { organization })
              : t("Shared.termsAcceptance.askAdminBody", { organization })}
          </p>
        </div>
        {canAccept ? (
          <TermsAcceptanceForm organizationId={organizationId} organizationName={organization} />
        ) : (
          <div className="flex gap-2">
            <CheckTermsAgainButton />
            <Button asChild variant="outline">
              <a href={SDP_TERMS_PATH} target="_blank" rel="noreferrer">
                {t("Shared.termsAcceptance.readTerms")}
              </a>
            </Button>
          </div>
        )}
      </div>
    </main>
  );
}

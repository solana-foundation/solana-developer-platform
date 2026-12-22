import { redirect } from "next/navigation";
import { requestOrganizationOwingTerms } from "@/lib/sdp-api";
import { getSdpAuth } from "@/lib/sdp-auth";
import { TermsAcceptanceScreen } from "./terms-acceptance-screen";
import { TermsOrganizationSwitch } from "./terms-organization-switch";

/**
 * Where an admin accepts the current Terms of Use. The updated-terms email links it for one
 * organization (`acceptTermsHref`), which becomes active first when the session is in another. It
 * takes the acceptance whether or not the dashboard enforces it yet (the `terms-acceptance-gate`
 * flag), and goes to the dashboard once nothing is owed.
 */
export default async function AcceptTermsPage({
  searchParams,
}: {
  searchParams: Promise<{ organization?: string | string[] }>;
}) {
  const [{ orgId }, { organization }] = await Promise.all([getSdpAuth(), searchParams]);
  if (typeof organization === "string" && organization !== orgId) {
    return <TermsOrganizationSwitch organizationId={organization} />;
  }
  if (!orgId || !(await requestOrganizationOwingTerms())) redirect("/dashboard");
  return <TermsAcceptanceScreen />;
}

import { redirect } from "next/navigation";
import { z } from "zod";
import { requestOrganizationOwingTerms } from "@/lib/sdp-api";
import { getSdpAuth } from "@/lib/sdp-auth";
import { TermsAcceptanceScreen } from "./terms-acceptance-screen";
import { TermsOrganizationSwitch } from "./terms-organization-switch";

/** A missing, empty or repeated `organization` names none, so the session's stands. */
const acceptTermsSearchSchema = z.object({
  organization: z.string().min(1).optional().catch(undefined),
});

/**
 * Where an admin accepts the current Terms of Use. The updated-terms email links it for one
 * organization (`acceptTermsHref`), which becomes active first when the session is in another. It
 * takes the acceptance before the dashboard enforces it too (`SDP_TERMS.enforcedFrom`), and goes to the dashboard once nothing is owed.
 */
export default async function AcceptTermsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ orgId }, search] = await Promise.all([getSdpAuth(), searchParams]);
  const { organization } = acceptTermsSearchSchema.parse(search);
  if (organization && organization !== orgId) {
    return <TermsOrganizationSwitch organizationId={organization} />;
  }
  if (!orgId || !(await requestOrganizationOwingTerms())) redirect("/dashboard");
  return <TermsAcceptanceScreen />;
}

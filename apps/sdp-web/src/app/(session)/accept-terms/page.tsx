import { redirect } from "next/navigation";
import { requestOrganizationOwingTerms } from "@/lib/sdp-api";
import { getSdpAuth } from "@/lib/sdp-auth";
import { TermsAcceptanceScreen } from "./terms-acceptance-screen";

/**
 * Where an admin accepts the current Terms of Use (`ACCEPT_TERMS_PATH`), linked from the
 * updated-terms email. It takes the acceptance whether or not the dashboard enforces it yet
 * (the `terms-acceptance-gate` flag), and goes to the dashboard once nothing is owed.
 */
export default async function AcceptTermsPage() {
  const { orgId } = await getSdpAuth();
  if (!orgId || !(await requestOrganizationOwingTerms())) redirect("/dashboard");
  return <TermsAcceptanceScreen />;
}

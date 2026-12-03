import { auth } from "@clerk/nextjs/server";
import { RecordSection } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { getTranslations } from "@/i18n/server";
import { OrganizationDetails } from "./organization-details";
import { loadOrganizationName } from "./organization-settings-load";

/** The organization's name, as SDP stores it, and its ID. Admins rename it here. */
export async function OrganizationDetailsSection({ canRename }: { canRename: boolean }) {
  const [{ orgId }, t, organization] = await Promise.all([
    auth(),
    getTranslations(),
    loadOrganizationName(),
  ]);

  if (!orgId) {
    return null;
  }
  if (!organization.ok) {
    return (
      <RecordSection title={t("Shared.organizationSettings.detailsTitle")}>
        <p className="text-body text-error" role="alert">
          {t("Shared.organizationSettings.loadFailed", { error: organization.error })}
        </p>
      </RecordSection>
    );
  }
  return (
    <OrganizationDetails
      organizationId={organization.organizationId}
      clerkOrganizationId={orgId}
      initialName={organization.name}
      canRename={canRename}
    />
  );
}

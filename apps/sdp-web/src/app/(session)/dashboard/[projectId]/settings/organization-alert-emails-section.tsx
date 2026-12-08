import { RecordSection } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { getTranslations } from "@/i18n/server";
import { AlertEmailPreferencesForm } from "./alert-email-preferences-form";
import { loadAlertEmailPreferences } from "./organization-settings-load";

/**
 * The alert emails the signed-in admin gets (HOO-2299). Each admin sets their own: the choices
 * here change nothing for the organization's other admins.
 */
export async function OrganizationAlertEmailsSection() {
  const [t, preferences] = await Promise.all([getTranslations(), loadAlertEmailPreferences()]);

  return (
    <RecordSection id="email-alerts" title={t("Shared.organizationAlertEmails.title")}>
      {preferences.ok ? (
        <AlertEmailPreferencesForm initialMutedTopics={preferences.mutedTopics} />
      ) : (
        <p className="text-body text-error" role="alert">
          {t("Shared.organizationAlertEmails.loadFailed", { error: preferences.error })}
        </p>
      )}
    </RecordSection>
  );
}

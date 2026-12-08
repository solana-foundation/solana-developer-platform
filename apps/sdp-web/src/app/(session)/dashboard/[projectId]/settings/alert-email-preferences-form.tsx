"use client";

import { ALERT_EMAIL_TOPICS, type AlertEmailTopic } from "@sdp/types/admin-alerts";
import { ToggleSwitch } from "@sdp/ui/toggle-switch";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { RecordActionRow } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import { refreshKeepingDashboardUrl } from "@/lib/dashboard-url-state";
import { saveAlertEmailPreferences } from "./alert-email-preferences";

const TOPIC_KEYS = {
  api_keys: "apiKeys",
  custody_wallets: "custodyWallets",
  custody_policy: "custodyPolicy",
} as const satisfies Record<AlertEmailTopic, string>;

/**
 * The signed-in admin's own alert emails: the alerts always sent, then one switch per topic they
 * can turn off. Each switch saves the whole list, and every switch waits while one saves.
 */
export function AlertEmailPreferencesForm({
  initialMutedTopics,
}: {
  initialMutedTopics: readonly string[];
}) {
  const t = useTranslations();
  const router = useRouter();
  const [muted, setMuted] = useState<readonly string[]>(initialMutedTopics);
  const [isPending, startTransition] = useTransition();

  const save = (topic: AlertEmailTopic, enabled: boolean) => {
    const next = enabled ? muted.filter((entry) => entry !== topic) : [...muted, topic];
    const label = t(`Shared.organizationAlertEmails.topics.${TOPIC_KEYS[topic]}.label`);
    startTransition(async () => {
      const result = await saveAlertEmailPreferences(next);
      if (!result.ok) {
        toast.error(t("Shared.organizationAlertEmails.saveFailed", { error: result.error }));
        return;
      }
      setMuted(result.value);
      // The tabs remount their panels from the page's server props, so those must hold the save.
      refreshKeepingDashboardUrl(router);
      toast.success(
        result.value.includes(topic)
          ? t("Shared.organizationAlertEmails.savedOff", { topic: label })
          : t("Shared.organizationAlertEmails.savedOn", { topic: label })
      );
    });
  };

  return (
    <div className="flex flex-col">
      <p className="text-body text-secondary">{t("Shared.organizationAlertEmails.intro")}</p>
      <RecordActionRow
        label={t("Shared.organizationAlertEmails.alwaysSent.label")}
        hint={t("Shared.organizationAlertEmails.alwaysSent.hint")}
        control={
          <span className="text-body text-secondary">
            {t("Shared.organizationAlertEmails.alwaysOn")}
          </span>
        }
      />
      {ALERT_EMAIL_TOPICS.map((topic) => {
        const key = TOPIC_KEYS[topic];
        const enabled = !muted.includes(topic);
        const labelId = `alert-emails-${topic}-label`;
        const hintId = `alert-emails-${topic}-hint`;
        return (
          <RecordActionRow
            key={topic}
            label={
              <span id={labelId}>{t(`Shared.organizationAlertEmails.topics.${key}.label`)}</span>
            }
            hint={<span id={hintId}>{t(`Shared.organizationAlertEmails.topics.${key}.hint`)}</span>}
            control={
              <span className="flex items-center gap-3">
                <span aria-hidden="true" className="text-body text-secondary">
                  {enabled
                    ? t("Shared.organizationAlertEmails.stateOn")
                    : t("Shared.organizationAlertEmails.stateOff")}
                </span>
                <ToggleSwitch
                  aria-labelledby={labelId}
                  aria-describedby={hintId}
                  checked={enabled}
                  onChange={(next) => save(topic, next)}
                  disabled={isPending}
                />
              </span>
            }
          />
        );
      })}
    </div>
  );
}

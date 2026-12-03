"use client";

import { useOrganization } from "@clerk/nextjs";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  RecordList,
  RecordRow,
  RecordSection,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import { refreshKeepingDashboardUrl } from "@/lib/dashboard-url-state";
import { saveOrganizationName } from "./organization-settings";

const NAME_FIELD_ID = "organization-name";
// The API's limit on an organization name.
const NAME_MAX_LENGTH = 100;

type NameEdit = { mode: "viewing" } | { mode: "editing"; draft: string };

export function OrganizationDetails({
  organizationId,
  clerkOrganizationId,
  initialName,
  canRename,
}: {
  organizationId: string;
  clerkOrganizationId: string;
  initialName: string;
  canRename: boolean;
}) {
  const t = useTranslations();
  const router = useRouter();
  const { organization: clerkOrganization } = useOrganization();
  const [name, setName] = useState(initialName);
  const [edit, setEdit] = useState<NameEdit>({ mode: "viewing" });
  // One key per intended name: a retried save repeats it, a different name gets a new one.
  const pendingSave = useRef<{ name: string; key: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const save = (draft: string) => {
    const next = draft.trim();
    startTransition(async () => {
      if (pendingSave.current?.name !== next) {
        pendingSave.current = { name: next, key: crypto.randomUUID() };
      }
      const result = await saveOrganizationName(organizationId, next, pendingSave.current.key);
      if (!result.ok) {
        toast.error(t("Shared.organizationSettings.renameFailed", { error: result.error }));
        return;
      }
      setName(result.value);
      setEdit({ mode: "viewing" });
      pendingSave.current = null;
      refreshKeepingDashboardUrl(router);
      // The API has renamed the Clerk organization; reloading it relabels the workspace switcher.
      try {
        await clerkOrganization?.reload();
      } catch {
        toast.success(t("Shared.organizationSettings.renamedSwitcherStale"));
        return;
      }
      toast.success(t("Shared.organizationSettings.renamed"));
    });
  };

  switch (edit.mode) {
    case "viewing":
      return (
        <RecordSection
          title={t("Shared.organizationSettings.detailsTitle")}
          aside={
            canRename ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setEdit({ mode: "editing", draft: name })}
              >
                {t("Shared.organizationSettings.rename")}
              </Button>
            ) : null
          }
        >
          <RecordList>
            <RecordRow label={t("Shared.organizationSettings.name")}>{name}</RecordRow>
            <RecordRow
              label={t("Shared.SharedComponents.organizationId")}
              copy={clerkOrganizationId}
            >
              <span className="tabular-nums">{clerkOrganizationId}</span>
            </RecordRow>
          </RecordList>
        </RecordSection>
      );
    case "editing":
      return (
        <RecordSection title={t("Shared.organizationSettings.detailsTitle")}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save(edit.draft);
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={NAME_FIELD_ID}>{t("Shared.organizationSettings.name")}</Label>
              <Input
                id={NAME_FIELD_ID}
                value={edit.draft}
                maxLength={NAME_MAX_LENGTH}
                autoComplete="off"
                autoFocus
                disabled={isPending}
                onChange={(event) => setEdit({ mode: "editing", draft: event.currentTarget.value })}
              />
            </div>
            <div className="flex gap-2">
              <Button
                type="submit"
                size="sm"
                loading={isPending}
                disabled={edit.draft.trim() === "" || edit.draft.trim() === name}
              >
                {t("Shared.organizationSettings.save")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isPending}
                onClick={() => setEdit({ mode: "viewing" })}
              >
                {t("Shared.organizationSettings.cancel")}
              </Button>
            </div>
          </form>
        </RecordSection>
      );
    default: {
      const unreachable: never = edit;
      return unreachable;
    }
  }
}

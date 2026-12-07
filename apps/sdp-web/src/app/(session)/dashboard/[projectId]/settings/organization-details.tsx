"use client";

import { useOrganization, useOrganizationList } from "@clerk/nextjs";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { PencilIcon } from "lucide-react";
import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import {
  RecordList,
  RecordRow,
  RecordSection,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import {
  organizationQueryKey,
  readOrganizationName,
  saveOrganizationName,
} from "./organization-settings";

const NAME_FIELD_ID = "organization-name";
// The API's limit on an organization name.
const NAME_MAX_LENGTH = 100;

type NameEdit = { mode: "viewing" } | { mode: "editing"; draft: string };

/** The organization's name, as SDP stores it, and its ID. Admins rename it here. */
export function OrganizationDetails({
  organizationId,
  clerkOrganizationId,
  canRename,
}: {
  organizationId: string;
  clerkOrganizationId: string;
  canRename: boolean;
}) {
  const t = useTranslations();
  const { organization: clerkOrganization } = useOrganization();
  // The workspace switcher's own parameters, so both share one Clerk membership list.
  const { userMemberships } = useOrganizationList({ userMemberships: { infinite: true } });
  const organizationName = useSWR(organizationQueryKey(organizationId), () =>
    readOrganizationName(organizationId)
  );
  const [edit, setEdit] = useState<NameEdit>({ mode: "viewing" });
  // One key per intended name: a retried save repeats it, a different name gets a new one.
  const pendingSave = useRef<{ name: string; key: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const title = t("Shared.organizationSettings.detailsTitle");

  if (organizationName.error) {
    return (
      <RecordSection title={title}>
        <p className="text-body text-error" role="alert">
          {t("Shared.organizationSettings.loadFailed", {
            error: organizationName.error.message,
          })}
        </p>
      </RecordSection>
    );
  }
  if (organizationName.data === undefined) {
    return (
      <RecordSection title={title}>
        <SkeletonBlock className="h-5 w-64 max-w-full" />
      </RecordSection>
    );
  }
  const name = organizationName.data;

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
      await organizationName.mutate(result.value, { revalidate: false });
      setEdit({ mode: "viewing" });
      pendingSave.current = null;
      // The API has renamed the Clerk organization; reloading the active organization relabels
      // the switcher's trigger, revalidating the membership list relabels its menu.
      try {
        await Promise.all([clerkOrganization?.reload(), userMemberships.revalidate?.()]);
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
        <RecordSection title={title}>
          <RecordList>
            <RecordRow
              label={t("Shared.organizationSettings.name")}
              action={
                canRename ? (
                  <button
                    type="button"
                    aria-label={t("Shared.organizationSettings.rename")}
                    onClick={() => setEdit({ mode: "editing", draft: name })}
                    className="-my-0.5 inline-grid size-6 shrink-0 place-items-center rounded-sm text-tertiary outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-[var(--button-focus-ring)]"
                  >
                    <PencilIcon aria-hidden="true" className="size-3.5" />
                  </button>
                ) : null
              }
            >
              {name}
            </RecordRow>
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
        <RecordSection title={title}>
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

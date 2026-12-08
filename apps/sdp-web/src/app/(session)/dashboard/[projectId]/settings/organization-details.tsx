"use client";

import { useOrganization } from "@clerk/nextjs";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@sdp/types/organizations";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { PencilIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  RecordActionRow,
  RecordList,
  RecordRow,
  RecordSection,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import { refreshKeepingDashboardUrl } from "@/lib/dashboard-url-state";
import { saveOrganizationName } from "./organization-settings";
import type { OrganizationNameLoad } from "./organization-settings-load";

/** `rename` is SDP's name for an admin, or its load error; null for everyone else. */
export function OrganizationDetails({ rename }: { rename: OrganizationNameLoad | null }) {
  const t = useTranslations();
  const { organization } = useOrganization();

  if (!organization) {
    return null;
  }
  const label = t("Shared.organizationSettings.name");
  return (
    <RecordSection title={t("Shared.organizationSettings.detailsTitle")}>
      <RecordList>
        {(() => {
          // A member reads Clerk's copy; an admin, SDP's name or why it could not be read.
          switch (rename?.ok) {
            case undefined:
              return <RecordRow label={label}>{organization.name}</RecordRow>;
            case true:
              return (
                // A save shows at once; the next name the server sends remounts the row, so it
                // gives way to that name, even another admin's rename back to the old one.
                <OrganizationNameRow
                  key={rename.name}
                  organizationId={rename.organizationId}
                  serverName={rename.name}
                  onSaved={() => {
                    // The switcher reads Clerk's copy, which the API renamed after its commit.
                    organization.reload().catch((error: unknown) => {
                      console.error("Could not reload the organization after a rename", error);
                    });
                  }}
                />
              );
            case false:
              return (
                <RecordRow label={label}>
                  <span className="text-error" role="alert">
                    {t("Shared.organizationSettings.nameLoadFailed", { error: rename.error })}
                  </span>
                </RecordRow>
              );
            default: {
              const unreachable: never = rename;
              return unreachable;
            }
          }
        })()}
        <RecordRow label={t("Shared.SharedComponents.organizationId")} copy={organization.id}>
          <span className="tabular-nums">{organization.id}</span>
        </RecordRow>
      </RecordList>
    </RecordSection>
  );
}

function OrganizationNameRow({
  organizationId,
  serverName,
  onSaved,
}: {
  organizationId: string;
  serverName: string;
  onSaved: () => void;
}) {
  const t = useTranslations();
  const router = useRouter();
  const [name, setName] = useState(serverName);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  // One key per intended name: a retried save repeats it, another name gets a new one.
  const pendingSave = useRef<{ name: string; key: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  const label = t("Shared.organizationSettings.name");
  const trimmed = draft.trim();

  if (!editing) {
    return (
      <RecordRow label={label}>
        <span className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 truncate">{name}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("Shared.organizationSettings.rename")}
            onClick={() => {
              setDraft(name);
              setEditing(true);
            }}
          >
            <PencilIcon aria-hidden="true" />
          </Button>
        </span>
      </RecordRow>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (trimmed === name) {
      setEditing(false);
      return;
    }
    startTransition(async () => {
      if (pendingSave.current?.name !== trimmed) {
        pendingSave.current = { name: trimmed, key: crypto.randomUUID() };
      }
      const result = await saveOrganizationName(organizationId, trimmed, pendingSave.current.key);
      if (!result.ok) {
        toast.error(t("Shared.organizationSettings.renameFailed", { error: result.error }));
        return;
      }
      pendingSave.current = null;
      setName(result.value);
      onSaved();
      setEditing(false);
      refreshKeepingDashboardUrl(router);
      toast.success(t("Shared.organizationSettings.renamed"));
    });
  };

  return (
    <RecordActionRow
      label={
        <label htmlFor="organization-name" className="text-meta font-normal text-secondary">
          {label}
        </label>
      }
      control={
        <form onSubmit={submit} className="flex min-w-0 items-center gap-2">
          <Input
            id="organization-name"
            value={draft}
            maxLength={ORGANIZATION_NAME_MAX_LENGTH}
            autoFocus
            disabled={isPending}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEditing(false);
            }}
            className="min-w-0 @xl:w-72"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isPending}
            onClick={() => setEditing(false)}
          >
            {t("Shared.organizationSettings.cancelRename")}
          </Button>
          <Button type="submit" size="sm" loading={isPending} disabled={trimmed.length === 0}>
            {t("Shared.organizationSettings.saveRename")}
          </Button>
        </form>
      }
    />
  );
}

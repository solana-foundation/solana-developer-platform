"use client";

import { useOrganization } from "@clerk/nextjs";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { PencilIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  RecordList,
  RecordRow,
  RecordSection,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import { refreshKeepingDashboardUrl } from "@/lib/dashboard-url-state";
import { saveOrganizationName } from "./organization-settings";
import type { OrganizationNameLoad } from "./organization-settings-load";

const MAX_NAME_LENGTH = 100;

/**
 * The organization's name and ID; with `rename`, the name row carries a pencil that edits it.
 *
 * @param props - The component props.
 * @param props.rename - SDP's name for an admin, or its load error; null for everyone else.
 */
export function OrganizationDetails({ rename }: { rename: OrganizationNameLoad | null }) {
  const t = useTranslations();
  const { organization } = useOrganization();
  // A save shows at once; it gives way as soon as the server's name differs from the one it
  // renamed, which is the save itself after the refresh or another admin's rename.
  const [saved, setSaved] = useState<{ from: string; name: string } | null>(null);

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
                <OrganizationNameRow
                  organizationId={rename.organizationId}
                  name={saved?.from === rename.name ? saved.name : rename.name}
                  onSaved={(name) => {
                    setSaved({ from: rename.name, name });
                    // The switcher reads Clerk's copy, which the API renamed after its commit.
                    void organization.reload();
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
  name,
  onSaved,
}: {
  organizationId: string;
  name: string;
  onSaved: (name: string) => void;
}) {
  const t = useTranslations();
  const router = useRouter();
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
      onSaved(result.value);
      setEditing(false);
      refreshKeepingDashboardUrl(router);
      toast.success(t("Shared.organizationSettings.renamed"));
    });
  };

  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-2 border-b border-border-subtle py-2.5 last:border-b-0 @xl:flex-row @xl:items-center @xl:justify-between @xl:gap-4"
    >
      <label htmlFor="organization-name" className="shrink-0 text-meta leading-5 text-secondary">
        {label}
      </label>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id="organization-name"
          value={draft}
          maxLength={MAX_NAME_LENGTH}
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
      </div>
    </form>
  );
}

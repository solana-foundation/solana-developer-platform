"use client";

import { useClerk } from "@clerk/nextjs";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@sdp/types/organizations";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { createOrganization } from "@/app/(session)/dashboard/create-organization-actions";
import { useTranslations } from "@/i18n/provider";

/**
 * The "Name your organization" step for a signed-in person with no
 * organization and no invitation: SDP creates it and makes them its admin,
 * then the session switches to it. A person who already created one is shown
 * it, and opening it repeats the request under its name, which returns it and
 * restores a Clerk membership Clerk lost.
 */
export function CreateOrganizationForm() {
  const t = useTranslations();
  const router = useRouter();
  const clerk = useClerk();
  const [name, setName] = useState("");
  const [isPending, startTransition] = useTransition();
  const [alreadyCreated, setAlreadyCreated] = useState<string | null>(null);
  const trimmedName = name.trim();

  const submit = (organizationName: string) => {
    startTransition(async () => {
      // SDP refuses a session whose active organization it links. Clearing it
      // is best effort: with personal accounts off, Clerk keeps an
      // organization active, and the API allows one SDP never linked.
      if (clerk.organization) {
        await clerk.setActive({ organization: null });
      }
      const result = await createOrganization(organizationName);
      if (!result.ok) {
        if (result.alreadyCreated) {
          setAlreadyCreated(result.alreadyCreated.organizationName);
          return;
        }
        toast.error(t("Shared.SharedComponents.createOrganizationFailed", { error: result.error }));
        return;
      }
      await clerk.setActive({ organization: result.clerkOrganizationId });
      router.refresh();
    });
  };

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        submit(trimmedName);
      }}
    >
      <div className="flex flex-col gap-2">
        <label htmlFor="organization-name" className="text-meta font-medium text-primary">
          {t("Shared.SharedComponents.organizationNameLabel")}
        </label>
        <Input
          id="organization-name"
          name="name"
          value={name}
          maxLength={ORGANIZATION_NAME_MAX_LENGTH}
          autoComplete="organization"
          placeholder={t("Shared.SharedComponents.organizationNamePlaceholder")}
          disabled={isPending}
          onChange={(event) => {
            setName(event.target.value);
            setAlreadyCreated(null);
          }}
        />
      </div>
      {alreadyCreated === null ? (
        <Button
          type="submit"
          className="w-full"
          disabled={trimmedName.length === 0}
          loading={isPending}
        >
          {t("Shared.SharedComponents.createOrganizationSubmit")}
        </Button>
      ) : (
        <div className="flex flex-col gap-3">
          <p role="status" className="text-body text-secondary">
            {t("Shared.SharedComponents.organizationAlreadyCreated", {
              organization: alreadyCreated,
            })}
          </p>
          <Button
            type="button"
            className="w-full"
            loading={isPending}
            onClick={() => submit(alreadyCreated)}
          >
            {t("Shared.SharedComponents.openCreatedOrganization", {
              organization: alreadyCreated,
            })}
          </Button>
        </div>
      )}
    </form>
  );
}

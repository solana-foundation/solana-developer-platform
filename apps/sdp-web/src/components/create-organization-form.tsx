"use client";

import { useClerk } from "@clerk/nextjs";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@sdp/types/organizations";
import { assertNever } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  type CreatedOrganization,
  createOrganization,
} from "@/app/(session)/dashboard/create-organization-actions";
import { useTranslations } from "@/i18n/provider";

/** Naming a new organization, or offering the one the person already created. */
type FormStep = { kind: "entry" } | { kind: "recovery"; organization: CreatedOrganization };

const ENTRY: FormStep = { kind: "entry" };

/**
 * The "Name your organization" step for a signed-in person with no
 * organization and no invitation: SDP creates it and makes them its admin,
 * then the session switches to it. A person who already created one is shown
 * it, and opening it repeats the request for that organization's id, which
 * returns it (restoring a Clerk membership a deleted Clerk account took) and
 * never creates another; if it is gone, they are back at naming one.
 */
export function CreateOrganizationForm() {
  const t = useTranslations();
  const router = useRouter();
  const clerk = useClerk();
  const [name, setName] = useState("");
  const [isPending, startTransition] = useTransition();
  const [step, setStep] = useState<FormStep>(ENTRY);
  const trimmedName = name.trim();

  const submit = (organizationName: string, reopen?: CreatedOrganization) => {
    startTransition(async () => {
      // SDP refuses a session whose active organization it links. Clearing it
      // is best effort: with personal accounts off, Clerk keeps an
      // organization active, and the API allows one SDP never linked.
      if (clerk.organization) {
        await clerk.setActive({ organization: null });
      }
      const result = reopen
        ? await createOrganization(organizationName, reopen.organizationId)
        : await createOrganization(organizationName);
      if (!result.ok) {
        if (result.alreadyCreated) {
          setStep({ kind: "recovery", organization: result.alreadyCreated });
          return;
        }
        if (reopen) {
          setStep(ENTRY);
        }
        toast.error(t("Shared.SharedComponents.createOrganizationFailed", { error: result.error }));
        return;
      }
      await clerk.setActive({ organization: result.clerkOrganizationId });
      router.refresh();
    });
  };

  const renderStep = () => {
    switch (step.kind) {
      case "entry":
        return (
          <Button
            type="submit"
            className="w-full"
            disabled={trimmedName.length === 0}
            loading={isPending}
          >
            {t("Shared.SharedComponents.createOrganizationSubmit")}
          </Button>
        );
      case "recovery":
        return (
          <div className="flex flex-col gap-3">
            <p role="status" className="text-body text-secondary">
              {t("Shared.SharedComponents.organizationAlreadyCreated", {
                organization: step.organization.organizationName,
              })}
            </p>
            <Button
              type="button"
              className="w-full"
              loading={isPending}
              onClick={() => submit(step.organization.organizationName, step.organization)}
            >
              {t("Shared.SharedComponents.openCreatedOrganization", {
                organization: step.organization.organizationName,
              })}
            </Button>
          </div>
        );
      default:
        return assertNever(step);
    }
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
            setStep(ENTRY);
          }}
        />
      </div>
      {renderStep()}
    </form>
  );
}

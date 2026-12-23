"use client";

import { useOrganization, useOrganizationList } from "@clerk/nextjs";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { ChevronRightIcon, LoaderCircleIcon } from "lucide-react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { CreateOrganizationForm } from "@/components/create-organization-form";
import { SettleBlock, SettleWords } from "@/components/settle";
import { useTranslations } from "@/i18n/provider";

function OrganizationMark({ name, imageUrl }: { name: string; imageUrl?: string }) {
  if (imageUrl) {
    return (
      <Image
        src={imageUrl}
        alt=""
        width={36}
        height={36}
        unoptimized
        className="size-8 rounded-control-inner object-cover"
        aria-hidden="true"
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-control-inner bg-primary text-meta font-medium text-on-primary"
    >
      {name.trim().slice(0, 2).toUpperCase() || "?"}
    </span>
  );
}

const ENTRY_ROW_CLASS =
  "flex min-h-12 w-full items-center gap-3 rounded-control bg-fill px-3 py-2 text-body text-primary transition-colors hover:bg-fill-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-50";

/** Why SDP refused the session's organization, as the dashboard layout read it. */
export type OrganizationRefusal = "no-access" | "invitation-expired" | "organization-suspended";

type EntryState = OrganizationRefusal | "create" | "select" | "load-failed";

/**
 * Clerk's lists of the person's memberships and invitations, as far as they
 * have answered: "loading" until both first pages land, since Clerk reports
 * `isLoaded` once the user is known and serves each list as empty until its
 * request returns, and "failed" when either request failed, which is no
 * evidence the person has no organization.
 */
type ChoicesState = "loading" | "failed" | "loaded";

function resolveChoicesState(params: {
  isLoaded: boolean;
  lists: readonly { isLoading: boolean; isError: boolean }[];
}): ChoicesState {
  if (!params.isLoaded) return "loading";
  if (params.lists.some((list) => list.isError)) return "failed";
  if (params.lists.some((list) => list.isLoading)) return "loading";
  return "loaded";
}

function resolveEntryState(params: {
  refusal: OrganizationRefusal | null;
  choices: ChoicesState;
  hasChoices: boolean;
}): EntryState {
  if (params.refusal) return params.refusal;
  if (params.choices === "failed") return "load-failed";
  if (params.choices === "loaded" && !params.hasChoices) return "create";
  return "select";
}

function entryCopy(
  state: EntryState,
  t: ReturnType<typeof useTranslations>
): { title: string; description: string } {
  switch (state) {
    case "invitation-expired":
      return {
        title: t("Shared.SharedComponents.invitationExpiredTitle"),
        description: t("Shared.SharedComponents.invitationExpiredDescription"),
      };
    case "organization-suspended":
      return {
        title: t("Shared.SharedComponents.organizationSuspendedTitle"),
        description: t("Shared.SharedComponents.organizationSuspendedDescription"),
      };
    case "no-access":
      return {
        title: t("Shared.SharedComponents.noOrganizationAccessTitle"),
        description: t("Shared.SharedComponents.noOrganizationAccessDescription"),
      };
    case "load-failed":
      return {
        title: t("Shared.SharedComponents.loadOrganizationsFailedTitle"),
        description: t("Shared.SharedComponents.loadOrganizationsFailedDescription"),
      };
    case "create":
      return {
        title: t("Shared.SharedComponents.createOrganizationTitle"),
        description: t("Shared.SharedComponents.createOrganizationDescription"),
      };
    case "select":
      return {
        title: t("Shared.SharedComponents.selectOrganization"),
        description: t("Shared.SharedComponents.selectExistingOrganizationDescription"),
      };
    default: {
      const exhaustive: never = state;
      throw new Error(`Unknown entry state: ${String(exhaustive)}`);
    }
  }
}

/**
 * Entry state for a signed-in person with no organization selected for the
 * session: their organizations to pick from, their pending invitations to
 * accept, or, with neither, the step that creates their organization in SDP
 * (ADR 0012). With a `refusal`, the session's organization is one SDP refused,
 * so the same choices are offered under that explanation.
 *
 * @param props.refusal - Why SDP refused the session's organization, or null.
 */
export function SelectExistingOrganizationPanel({
  refusal,
  hasChoices,
}: {
  refusal: OrganizationRefusal | null;
  hasChoices: boolean;
}) {
  const t = useTranslations();
  if (hasChoices) return <OrganizationChoices refusal={refusal} />;
  if (refusal === null) return <NameOrganization {...entryCopy("create", t)} />;
  return (
    <section className="flex flex-col gap-8">
      <EntryHeading {...entryCopy(refusal, t)} />
      <CreateOrganizationForm />
    </section>
  );
}

function NameOrganization({ title, description }: { title: string; description: string }) {
  return (
    <section className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h1 className="text-heading font-medium text-primary">
          <SettleWords text={title} />
        </h1>
        <SettleBlock index={0}>
          <p className="text-body text-secondary">{description}</p>
        </SettleBlock>
      </div>
      <SettleBlock index={1}>
        <CreateOrganizationForm />
      </SettleBlock>
    </section>
  );
}

function EntryHeading({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col gap-2">
      <h1 className="text-heading font-medium text-primary">{title}</h1>
      <p className="text-body text-secondary">{description}</p>
    </div>
  );
}

function OrganizationChoices({ refusal }: { refusal: OrganizationRefusal | null }) {
  const t = useTranslations();
  const router = useRouter();
  const { userMemberships, userInvitations, setActive, isLoaded } = useOrganizationList({
    userMemberships: { infinite: true },
    userInvitations: { infinite: true },
  });
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const { organization: activeOrganization } = useOrganization();
  // The organization SDP refused is no way forward, so it is not offered again.
  const memberships = (userMemberships.data ?? []).filter(
    (membership) => refusal === null || membership.organization.id !== activeOrganization?.id
  );
  const invitations = userInvitations.data ?? [];
  const choices = resolveChoicesState({
    isLoaded,
    lists: [userMemberships, userInvitations],
  });
  const entryState = resolveEntryState({
    refusal,
    choices,
    hasChoices: memberships.length > 0 || invitations.length > 0,
  });
  const copy = entryCopy(entryState, t);

  return (
    <section className="flex flex-col gap-8">
      <EntryHeading {...copy} />

      <div
        className="flex flex-col gap-2"
        aria-busy={switchingTo !== null || choices === "loading" || userMemberships.isFetching}
      >
        {choices === "loading" ? (
          <div className="flex items-center gap-2 text-body text-secondary">
            <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
            {t("Shared.SharedComponents.loading")}
          </div>
        ) : null}

        {choices === "failed" ? (
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            loading={userMemberships.isFetching || userInvitations.isFetching}
            onClick={() => {
              void userMemberships.revalidate?.();
              void userInvitations.revalidate?.();
            }}
          >
            {t("Shared.SharedComponents.retry")}
          </Button>
        ) : null}

        {choices === "loaded" && memberships.length === 0 && invitations.length === 0 ? (
          <CreateOrganizationForm />
        ) : null}

        {invitations.map((invitation) => {
          const organization = invitation.publicOrganizationData;
          return (
            <button
              key={invitation.id}
              type="button"
              disabled={!setActive || switchingTo !== null}
              onClick={async () => {
                if (!setActive) return;
                setSwitchingTo(organization.id);
                try {
                  await invitation.accept();
                } catch {
                  setSwitchingTo(null);
                  toast.error(t("Shared.SharedComponents.acceptInvitationFailed"));
                  return;
                }
                // Accepted: the invitation becomes a membership, so a failed
                // switch leaves it to pick from the list rather than accept again.
                try {
                  await Promise.all([userInvitations.revalidate(), userMemberships.revalidate()]);
                  await setActive({ organization: organization.id });
                  router.refresh();
                } catch {
                  setSwitchingTo(null);
                  toast.error(t("Shared.SharedComponents.switchOrganizationFailed"));
                }
              }}
              className={cn(ENTRY_ROW_CLASS, "text-left")}
            >
              <OrganizationMark name={organization.name} imageUrl={organization.imageUrl} />
              <span className="min-w-0 flex-1 truncate font-medium">
                {t("Shared.SharedComponents.acceptInvitation", {
                  organization: organization.name,
                })}
              </span>
              {switchingTo === organization.id ? (
                <LoaderCircleIcon
                  className="size-4 animate-spin text-tertiary"
                  aria-hidden="true"
                />
              ) : (
                <ChevronRightIcon className="size-4 text-tertiary" aria-hidden="true" />
              )}
            </button>
          );
        })}

        {memberships.map((membership) => {
          const organization = membership.organization;
          const isSwitching = switchingTo === organization.id;

          return (
            <button
              key={organization.id}
              type="button"
              disabled={!setActive || switchingTo !== null}
              onClick={async () => {
                if (!setActive) return;
                setSwitchingTo(organization.id);
                try {
                  await setActive({ organization: organization.id });
                  router.refresh();
                } catch {
                  setSwitchingTo(null);
                }
              }}
              className={cn(ENTRY_ROW_CLASS, "text-left")}
            >
              <OrganizationMark name={organization.name} imageUrl={organization.imageUrl} />
              <span className="min-w-0 flex-1 truncate font-medium">{organization.name}</span>
              {isSwitching ? (
                <LoaderCircleIcon
                  className="size-4 animate-spin text-tertiary"
                  aria-hidden="true"
                />
              ) : (
                <ChevronRightIcon className="size-4 text-tertiary" aria-hidden="true" />
              )}
            </button>
          );
        })}

        {isLoaded && (userMemberships.hasNextPage || userInvitations.hasNextPage) ? (
          <button
            type="button"
            disabled={
              switchingTo !== null || userMemberships.isFetching || userInvitations.isFetching
            }
            onClick={() => {
              if (userMemberships.hasNextPage) userMemberships.fetchNext();
              if (userInvitations.hasNextPage) userInvitations.fetchNext();
            }}
            className={cn(ENTRY_ROW_CLASS, "justify-center font-medium")}
          >
            {userMemberships.isFetching || userInvitations.isFetching ? (
              <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
            ) : null}
            {t("Shared.SharedComponents.loadMore")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

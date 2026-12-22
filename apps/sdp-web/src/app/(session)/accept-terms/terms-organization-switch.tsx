"use client";

import { useClerk, useUser } from "@clerk/nextjs";
import { LoaderCircleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useTranslations } from "@/i18n/provider";

/**
 * Makes the organization a terms email names active, so its admin never reads or accepts for
 * another one. Clerk then renders the same address inside it. Someone who is not a member goes to
 * the dashboard.
 */
export function TermsOrganizationSwitch({ organizationId }: { organizationId: string }) {
  const t = useTranslations();
  const router = useRouter();
  const { setActive } = useClerk();
  const { isLoaded, user } = useUser();
  // One switch per organization: switching gives Clerk's user a new identity.
  const startedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isLoaded || startedRef.current === organizationId) return;
    startedRef.current = organizationId;

    async function openOrganization() {
      const isMember = user?.organizationMemberships.some(
        (membership) => membership.organization.id === organizationId
      );
      if (isMember) {
        await setActive({ organization: organizationId });
        return;
      }
      // react-doctor-disable-next-line nextjs-no-client-side-redirect -- only the browser knows the user's organizations, and the tab shows a loading frame until it goes
      router.replace("/dashboard");
    }

    openOrganization().catch((error: unknown) => {
      console.error("Could not open the organization a terms link names", error);
      // react-doctor-disable-next-line nextjs-no-client-side-redirect -- the switch failed in the browser
      router.replace("/dashboard");
    });
  }, [isLoaded, user, organizationId, router, setActive]);

  return (
    <main className="flex min-h-dvh items-center justify-center gap-2 bg-surface text-body text-secondary">
      <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
      {t("Shared.termsAcceptance.openingOrganization")}
    </main>
  );
}

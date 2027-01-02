import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { isModuleOpenToSignedInOrganization } from "@/flags/organization-preview";

/**
 * Subscriptions is its own module (beta) inside Payments: a release channel that leaves it out,
 * or a private preview that does not name the organization, 404s its pages on hand-typed URLs,
 * as the API refuses its routes there.
 */
export default async function SubscriptionsLayout({ children }: { children: ReactNode }) {
  if (!(await isModuleOpenToSignedInOrganization("subscriptions"))) {
    notFound();
  }

  return <>{children}</>;
}

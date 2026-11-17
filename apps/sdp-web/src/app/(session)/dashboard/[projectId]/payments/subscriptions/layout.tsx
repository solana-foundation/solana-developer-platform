import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";

/**
 * Subscriptions is its own module (beta) inside Payments: a release channel that leaves it out
 * 404s its pages on hand-typed URLs, as the API refuses its routes there.
 */
export default async function SubscriptionsLayout({ children }: { children: ReactNode }) {
  if (!isModuleInDeploymentReleaseChannel("subscriptions")) {
    notFound();
  }

  return <>{children}</>;
}

import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { isModuleOpenToSignedInOrganization } from "@/flags/organization-preview";

export default async function MarketsLayout({ children }: { children: ReactNode }) {
  // Module-level gate only: Markets runs when Earn or DvP does, and each sub-module's own
  // layout gates that sub-module, so a non-Earn sibling like DvP is not hidden by Earn's gate.
  //
  // A hand-typed URL still 404s before any child layout or page does auth or
  // data work. Keeping the sub-module reads out of the shared layout also keeps hard
  // navigations streaming each child route's own loading.tsx: a child layout
  // that suspends on a read paints THIS segment's loading boundary instead.
  if (!(await isModuleOpenToSignedInOrganization("markets"))) {
    notFound();
  }

  return <>{children}</>;
}

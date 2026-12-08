import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { earn } from "@/flags/modules";

/**
 * The Earn sub-module gate: the release channel, or a private preview the organization is
 * allowlisted for. Markets is gated one level up; this one is held here so a non-Earn sibling
 * like DvP is not hidden by it.
 */
export default async function EarnLayout({ children }: { children: ReactNode }) {
  if (!(await earn())) {
    notFound();
  }

  return <>{children}</>;
}

import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { dvp } from "@/flags/modules";

/**
 * The DvP sub-module gate: the release channel alone. Markets is gated one level up.
 *
 * Worth knowing: the swap program is deployed on devnet only, so the API
 * answers 403 on every other cluster even where this page shows.
 */
export default async function DvpLayout({ children }: { children: ReactNode }) {
  if (!(await dvp())) {
    notFound();
  }

  return <>{children}</>;
}

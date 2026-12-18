import { redirect } from "next/navigation";
import { PAYMENTS_ACTIVITY_HREF } from "@/lib/payments-routes";
import { requestProjectHref } from "@/lib/sdp-api";

/** The Transactions list moved to Payments' Activity tab; its links, filters and all, land there. */
export default async function LegacyTransactionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      // A module other than Payments is All activity's, so its link opens Activity instead.
      if (key !== "tab") query.append(key, entry);
    }
  }
  const module = query.get("module");
  const target =
    module !== null && module !== "payments"
      ? `/dashboard/activity?${query}`
      : `${PAYMENTS_ACTIVITY_HREF}${query.size > 0 ? `&${query}` : ""}`;
  redirect(await requestProjectHref(target));
}

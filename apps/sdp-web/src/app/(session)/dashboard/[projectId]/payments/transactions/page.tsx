import { redirect } from "next/navigation";
import { ACTIVITY_HREF, paymentsActivityHref } from "@/lib/payments-routes";
import { requestProjectHref } from "@/lib/sdp-api";

/** A search param's values: none, one, or each one repeated. */
function queryValues(value: string | string[] | undefined): readonly string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** The Transactions list moved to Payments' Activity tab; its links, filters and all, land there. */
export default async function LegacyTransactionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (key === "tab") continue;
    for (const entry of queryValues(value)) query.append(key, entry);
  }
  // A module other than Payments is All activity's, so its link opens Activity instead.
  const module = query.get("module");
  if (module !== null && module !== "payments") {
    redirect(await requestProjectHref(`${ACTIVITY_HREF}?${query}`));
  }
  query.delete("module");
  redirect(await requestProjectHref(paymentsActivityHref(Object.fromEntries(query))));
}

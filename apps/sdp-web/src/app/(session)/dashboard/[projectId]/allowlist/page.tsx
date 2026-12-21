import { redirect } from "next/navigation";
import { requestProjectHref } from "@/lib/sdp-api";

/** The organization IP allowlist lives in Settings → Security. */
export default async function DashboardAllowlistPage() {
  redirect(await requestProjectHref("/dashboard/settings?tab=security"));
}

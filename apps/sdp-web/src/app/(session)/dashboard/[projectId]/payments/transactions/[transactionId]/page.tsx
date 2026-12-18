import { redirect } from "next/navigation";
import { transactionHref } from "@/lib/payments-routes";
import { requestProjectHref } from "@/lib/sdp-api";

/** A transaction's page moved under Activity; its old links land there. */
export default async function LegacyTransactionPage({
  params,
}: {
  params: Promise<{ transactionId: string }>;
}) {
  const { transactionId } = await params;
  redirect(await requestProjectHref(transactionHref(decodeURIComponent(transactionId))));
}

import { notFound, redirect } from "next/navigation";
import { AddConnectionFlow } from "@/app/(session)/dashboard/[projectId]/wallets/connections/add-connection-flow";
import { custodyConnectionPageGate } from "@/lib/custody-connection-page.server";
import { requestProjectHref } from "@/lib/sdp-api";

export default async function NewCustodyConnectionPage({
  params,
}: {
  params: Promise<{ provider: string }>;
}) {
  const { provider } = await params;
  // The provider page's connections gate, shared with every link to this page.
  const gate = await custodyConnectionPageGate(provider);
  if (!gate.open) {
    if (gate.reason === "signed_out") redirect("/dashboard");
    if (gate.reason === "not_permitted") {
      redirect(await requestProjectHref(`/dashboard/integrations/${provider}`));
    }
    notFound();
  }

  return <AddConnectionFlow provider={gate.provider} />;
}

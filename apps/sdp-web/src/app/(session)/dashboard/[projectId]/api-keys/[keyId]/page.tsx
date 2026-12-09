import { auth } from "@clerk/nextjs/server";
import { notFound, redirect } from "next/navigation";
import { grantableActionsInChannel } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-authoring";
import { fetchApiKeyAuthoringWallets } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-authoring.data";
import { ApiKeyDetailWorkspace } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-detail-workspace";
import { fetchApiKey } from "@/app/(session)/dashboard/[projectId]/api-keys/api-keys.data";
import { organizationModulePredicate } from "@/flags/organization-preview";
import { createSdpApiClient } from "@/lib/sdp-api";

export const dynamic = "force-dynamic";

export default async function ApiKeyDetailPage({ params }: { params: Promise<{ keyId: string }> }) {
  const [{ orgId }, { keyId }] = await Promise.all([auth(), params]);
  if (!orgId) {
    redirect("/dashboard");
  }

  const client = await createSdpApiClient();
  const [apiKey, wallets, isModuleInChannel] = await Promise.all([
    fetchApiKey(client, decodeURIComponent(keyId)),
    fetchApiKeyAuthoringWallets(client),
    organizationModulePredicate(),
  ]);
  if (!apiKey) {
    notFound();
  }

  return (
    <ApiKeyDetailWorkspace
      initialKey={apiKey}
      initialWallets={wallets}
      offeredActions={grantableActionsInChannel(isModuleInChannel)}
    />
  );
}

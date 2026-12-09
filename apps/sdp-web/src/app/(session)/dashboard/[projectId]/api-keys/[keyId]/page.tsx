import { auth } from "@clerk/nextjs/server";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { grantableActionsInChannel } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-authoring";
import { fetchApiKeyAuthoringWallets } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-authoring.data";
import { ApiKeyDetailWorkspace } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-detail-workspace";
import { apiKeyDetailSchema } from "@/app/(session)/dashboard/[projectId]/api-keys/api-keys.data";
import { organizationModulePredicate } from "@/flags/organization-preview";
import { createSdpApiClient } from "@/lib/sdp-api";

export const dynamic = "force-dynamic";

export default async function ApiKeyDetailPage({ params }: { params: Promise<{ keyId: string }> }) {
  const [{ orgId }, { keyId }] = await Promise.all([auth(), params]);
  if (!orgId) {
    redirect("/dashboard");
  }

  const client = await createSdpApiClient();
  const [response, wallets, isModuleInChannel] = await Promise.all([
    client.request(`/v1/api-keys/${encodeURIComponent(decodeURIComponent(keyId))}`),
    fetchApiKeyAuthoringWallets(client),
    organizationModulePredicate(),
  ]);
  if (response.status === 404) {
    notFound();
  }
  if (!response.ok) {
    throw new Error(`Unable to load API key (${response.status})`);
  }
  const apiKey = z.object({ data: apiKeyDetailSchema }).parse(await response.json()).data;

  return (
    <ApiKeyDetailWorkspace
      initialKey={apiKey}
      wallets={wallets}
      offeredActions={grantableActionsInChannel(isModuleInChannel)}
    />
  );
}

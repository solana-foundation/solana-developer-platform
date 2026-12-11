import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";
import { fetchApiKeyAuthoringWallets } from "./api-key-authoring.data";
import { type ApiKeyListItem, apiKeyListSchema } from "./api-keys.data";
import { ApiKeysWorkspace } from "./api-keys-workspace";

export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  const trace = createTimedTrace("dashboard.api_keys.page");
  let apiKeys: ApiKeyListItem[];
  let wallets: Awaited<ReturnType<typeof fetchApiKeyAuthoringWallets>>;
  try {
    const apiClient = await trace.step("create_sdp_api_client", () =>
      createSdpApiClient(trace.childContext("dashboard.api_keys.api"))
    );
    const [apiKeysResponse, walletsResponse] = await Promise.all([
      trace.step("fetch_api_keys", () => apiClient.fetch<unknown>("/v1/api-keys")),
      trace.step("fetch_wallets", () => fetchApiKeyAuthoringWallets(apiClient)),
    ]);
    apiKeys = apiKeyListSchema.parse(apiKeysResponse).apiKeys;
    wallets = walletsResponse;
    trace.log({ ok: true, apiKeyCount: apiKeys.length, walletCount: wallets.length });
  } catch (error) {
    trace.log({
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    throw error;
  }

  return <ApiKeysWorkspace initialApiKeys={apiKeys} initialWallets={wallets} />;
}

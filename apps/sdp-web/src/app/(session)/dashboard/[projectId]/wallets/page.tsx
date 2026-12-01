import { auth } from "@clerk/nextjs/server";
import type { CustodyConfigSummary } from "@sdp/types/custody";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { resolvePlaygroundApiBaseUrl } from "@/app/(session)/dashboard/[projectId]/playground-api-data";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import {
  isKnownCustodyProvider,
  type KnownCustodyProvider,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import {
  type WalletListEntry,
  walletListResponseSchema,
} from "@/app/(session)/dashboard/[projectId]/wallets/wallet-list-schema";
import { WalletsOverviewSkeleton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-route-skeletons";
import { DashboardTabRouteSkeleton } from "@/components/dashboard-tab-route-skeleton";
import { getTranslations } from "@/i18n/server";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { createTimedTrace } from "@/lib/request-tracing";
import {
  createSdpApiClient,
  requestOnboardingStatus,
  requestProjectHref,
  type SdpApiClient,
} from "@/lib/sdp-api";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { WORKSPACE_LOADING_PATH } from "@/lib/workspace-loading";
import { WalletsWorkspace } from "./wallets-workspace";

type SettledResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<SettledResult<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );
}

/** A failed read's message, or the fallback when what it threw was not an Error. */
function settledError(result: SettledResult<unknown>, fallback: string): string | null {
  if (result.ok) return null;
  return result.error instanceof Error ? result.error.message : fallback;
}

/** The providers with an active config that the catalogue knows. */
function activeKnownProviders(configs: readonly CustodyConfigSummary[]): KnownCustodyProvider[] {
  return configs
    .filter((config) => config.status === "active")
    .map((config) => config.provider)
    .filter(isKnownCustodyProvider);
}

async function getCustodyConfigs(
  request: SdpApiClient["request"]
): Promise<{ configs: CustodyConfigSummary[] }> {
  const res = await request("/v1/wallets/managed-signing/configurations");
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`SDP API request failed (${res.status}): ${body}`);
  }

  const json = (await res.json()) as {
    data: { configs: CustodyConfigSummary[] };
  };
  return json.data;
}

/** The first read of the Project's wallets, resolving to what the browser's own read does. */
async function readWallets(request: SdpApiClient["request"]): Promise<WalletListEntry[]> {
  // Without balances: the cards read those apart, so the list never waits on balance RPCs.
  const response = await request("/v1/wallets");
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SDP API request failed (${response.status}): ${body}`);
  }
  return walletListResponseSchema.parse(await response.json()).data.wallets;
}

/**
 * The Wallets page. The list is the browser's to read: the page only seeds that read, unawaited,
 * so the cards stream in with the page. The playground's providers are read here.
 */
export default async function WalletsPage() {
  const [t, { orgId }] = await Promise.all([getTranslations(), auth()]);
  if (!orgId) {
    redirect("/dashboard");
  }

  const trace = createTimedTrace("dashboard.wallets.page");

  try {
    const [onboarding, projectClient] = await Promise.all([
      // Shared with the layout's quick start: one onboarding read per request.
      trace.step("fetch_onboarding_status", requestOnboardingStatus),
      trace.step("create_sdp_api_client", () =>
        createSdpApiClient(trace.childContext("dashboard.wallets.api"))
      ),
    ]);

    if (!onboarding.linked) {
      trace.log({
        ok: true,
        linked: false,
      });

      redirect(
        `${WORKSPACE_LOADING_PATH}?return_to=${encodeURIComponent(await requestProjectHref("/dashboard/wallets"))}`
      );
    }

    // Started beside the configs read, once the page is known to render, and never awaited: the
    // seed handles its own failure, so the cards do not wait on the configs.
    const walletsSeed = seedDashboardRead(
      custodyQueryKeys.wallets(),
      readWallets(projectClient.request)
    );
    const configsResult = await trace.step("fetch_custody_configs", () =>
      settle(getCustodyConfigs(projectClient.request))
    );

    const connectedProviders = configsResult.ok
      ? activeKnownProviders(configsResult.value.configs)
      : [];
    const configsError = settledError(
      configsResult,
      t("DashboardCustody.unableToLoadWalletProviders")
    );

    const apiBaseUrl = resolvePlaygroundApiBaseUrl();

    trace.log({
      ok: true,
      linked: true,
      connectedProviderCount: connectedProviders.length,
    });

    return (
      <DashboardReadSeeds seeds={[walletsSeed]}>
        <Suspense fallback={<DashboardTabRouteSkeleton overview={<WalletsOverviewSkeleton />} />}>
          <WalletsWorkspace
            apiBaseUrl={apiBaseUrl}
            connectedProviders={connectedProviders}
            configsError={configsError}
          />
        </Suspense>
      </DashboardReadSeeds>
    );
  } catch (error) {
    trace.log({
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    throw error;
  }
}

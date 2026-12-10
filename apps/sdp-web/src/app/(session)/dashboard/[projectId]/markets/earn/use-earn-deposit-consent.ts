"use client";

import { useOrganization } from "@clerk/nextjs";
import { COUNTRY_CODES, countryByCode } from "@sdp/types/countries";
import useSWR from "swr";
import { z } from "zod";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import { countryInSentence } from "./earn-deposit-consent";
import { earnQueryKeys } from "./earn-query-key";

/** Long enough for a slow read, short enough that a stuck one never holds the deposit. */
const COUNTRY_READ_TIMEOUT_MS = 5_000;

const mainnetAccessCountrySchema = z.object({
  data: z.object({ countryCode: z.enum(COUNTRY_CODES).nullable() }),
});

/**
 * Who the deposit's consent line speaks for: the organization's name, and its country as it
 * reads after "based in". Either is undefined when SDP has none or its read failed, and the line
 * says so in general words instead. Loading holds the line, and the deposit, until both answer.
 */
export type EarnDepositConsent =
  | { status: "loading" }
  | { status: "ready"; organization: string | undefined; country: string | undefined };

async function fetchOrganizationCountry(organizationId: string): Promise<string | undefined> {
  const response = await dashboardRequest(
    `/api/dashboard/organizations/${encodeURIComponent(organizationId)}/mainnet-access`,
    { signal: AbortSignal.timeout(COUNTRY_READ_TIMEOUT_MS) }
  );
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  const parsed = mainnetAccessCountrySchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("Invalid mainnet access response");
  const { countryCode } = parsed.data.data;
  return countryCode === null ? undefined : countryInSentence(countryByCode(countryCode).name);
}

/**
 * The organization a deposit commits and the country it declared to SDP (the mainnet access
 * request records it). The name is Clerk's, which SDP's own record copies; the country is read
 * once per organization and never on focus, since it changes only through that request.
 *
 * @returns The consent's parties, or loading.
 */
export function useEarnDepositConsent(): EarnDepositConsent {
  const { organization, isLoaded } = useOrganization();
  const workspace = useOptionalDashboardWorkspace();
  const organizationId = workspace?.projects.find(
    ({ id }) => id === workspace.selectedProjectId
  )?.organizationId;
  const country = useSWR(
    organizationId === undefined ? null : earnQueryKeys.depositConsentCountry(organizationId),
    ([, id]) => fetchOrganizationCountry(id),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  if (!isLoaded || (organizationId !== undefined && country.isLoading)) {
    return { status: "loading" };
  }
  return {
    status: "ready",
    organization: organization?.name || undefined,
    country: country.error === undefined ? country.data : undefined,
  };
}

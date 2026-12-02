import { COMPLIANCE_PROVIDERS } from "@sdp/types/provider-access";
import { MANAGED_RPC_PROVIDERS } from "@sdp/types/rpc";
import { CUSTODY_PROVIDER_CATALOG } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import type { DashboardFlags } from "@/flags/dashboard";
import { rampProvidersInReleaseChannel } from "@/flags/release-channel";
import { type IntegrationSectionFamily, integrationTabFamilies } from "./integration-sections";

type IntegrationsSkeletonFlags = Pick<
  DashboardFlags,
  "compliance" | "custody" | "ramps" | "releaseChannel"
>;

export interface IntegrationsSkeletonSection {
  family: IntegrationSectionFamily;
  rows: number;
}

const CUSTODY_ROWS = CUSTODY_PROVIDER_CATALOG.filter((entry) => entry.visible).length;
const RPC_ROWS = MANAGED_RPC_PROVIDERS.filter((provider) => provider !== "default").length;

/**
 * The most rows each family can list, from the same catalogues the read decides over, so the
 * placeholder is never shorter than the page it stands in for.
 */
function familyRowCount(
  family: IntegrationSectionFamily,
  releaseChannel: DashboardFlags["releaseChannel"]
): number {
  switch (family) {
    case "custody":
      return CUSTODY_ROWS;
    case "rpc":
      return RPC_ROWS;
    case "ramps":
      return rampProvidersInReleaseChannel(releaseChannel).length;
    case "compliance":
      return COMPLIANCE_PROVIDERS.length;
    default: {
      const unhandledFamily: never = family;
      throw new Error(`Unhandled integration family: ${unhandledFamily}`);
    }
  }
}

export function familyRowsHaveChevron(family: IntegrationSectionFamily): boolean {
  switch (family) {
    case "custody":
      return true;
    case "rpc":
    case "ramps":
    case "compliance":
      return false;
    default: {
      const unhandledFamily: never = family;
      throw new Error(`Unhandled integration family: ${unhandledFamily}`);
    }
  }
}

export function integrationsSkeletonSections(
  flags: IntegrationsSkeletonFlags
): IntegrationsSkeletonSection[] {
  return integrationTabFamilies(flags).map((family) => ({
    family,
    rows: familyRowCount(family, flags.releaseChannel),
  }));
}

/** Custody and RPC run in every release channel, so they are the families safe to draw unflagged. */
export const UNFLAGGED_SECTIONS: IntegrationsSkeletonSection[] = [
  { family: "custody", rows: CUSTODY_ROWS },
  { family: "rpc", rows: RPC_ROWS },
];

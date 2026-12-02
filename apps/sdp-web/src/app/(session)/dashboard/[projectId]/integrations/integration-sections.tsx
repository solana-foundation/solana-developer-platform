import { CUSTODY_PROVIDER_CATEGORY_DETAILS } from "@sdp/types/custody";
import {
  type Integration,
  type IntegrationDisplayState,
  type Integrations,
  isConfigurableIntegrationDisplayState,
} from "@sdp/types/integrations";
import type { ReactNode } from "react";
import {
  CUSTODY_PROVIDER_CATALOG,
  getCustodyProviderEntry,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { ProviderBrandMark } from "@/components/provider-brand-mark";
import type { DashboardFlags } from "@/flags/dashboard";
import type { MessageKey } from "@/i18n/messages";
import type { useTranslations } from "@/i18n/provider";
import {
  COMPLIANCE_BRAND_MARKS,
  CUSTODY_BRAND_MARKS,
  RAMP_BRAND_MARKS,
  RPC_BRAND_MARKS,
} from "@/lib/provider-brand-marks";
import { integrationDisplayState, type ListedIntegration } from "./integration-display-state";

type Translate = ReturnType<typeof useTranslations>;

export interface IntegrationRow {
  key: string;
  provider: string;
  label: string;
  description: string;
  icon: ReactNode;
  category: string | null;
  state: IntegrationDisplayState;
  /** The provider's page; null when there is nothing for the project to configure. */
  href: string | null;
}

export type IntegrationSectionFamily = ListedIntegration["family"];

/** The catalog's sections, in the order it draws them. */
const INTEGRATION_SECTION_FAMILIES = [
  "custody",
  "rpc",
  "ramps",
  "compliance",
] as const satisfies readonly IntegrationSectionFamily[];

export interface IntegrationSection {
  family: IntegrationSectionFamily;
  title: string;
  description: string;
  rows: IntegrationRow[];
}

export const INTEGRATION_FAMILY_COPY_KEYS = {
  custody: {
    title: "Shared.integrations.custodyTitle",
    description: "Shared.integrations.custodyDescription",
  },
  rpc: { title: "Shared.integrations.rpcTitle", description: "Shared.integrations.rpcDescription" },
  ramps: {
    title: "Shared.integrations.rampsTitle",
    description: "Shared.integrations.rampsDescription",
  },
  compliance: {
    title: "Shared.integrations.complianceTitle",
    description: "Shared.integrations.complianceDescription",
  },
} as const satisfies Record<
  IntegrationSectionFamily,
  { title: MessageKey; description: MessageKey }
>;

const RPC_PROVIDER_LABELS = {
  alchemy: "Alchemy",
  helius: "Helius",
  nodit: "Nodit",
  quicknode: "QuickNode",
  triton: "Triton",
  validationcloud: "Validation Cloud",
} as const satisfies Record<Extract<Integration, { family: "rpc" }>["provider"], string>;

// Mark, name, category, state, chevron: one grid so every row's columns line up. A row with no
// chevron spans its state across the chevron's track, so the state ends at the row's edge.
export const INTEGRATION_ROW_COLUMNS =
  "grid grid-cols-[2.75rem_minmax(0,1fr)_auto_1rem] items-center gap-x-3 md:grid-cols-[2.75rem_minmax(0,1fr)_11rem_10rem_1rem]";

const RAMP_PROVIDER_LABELS = {
  moonpay: "MoonPay",
  stripe: "Stripe",
} as const satisfies Record<Extract<Integration, { family: "ramps" }>["provider"], string>;

const RAMP_DESCRIPTION_KEYS = {
  moonpay: "Shared.integrations.rampMoonpayDescription",
  stripe: "Shared.integrations.rampStripeDescription",
} as const satisfies Record<Extract<Integration, { family: "ramps" }>["provider"], MessageKey>;

const COMPLIANCE_PROVIDER_LABELS = {
  range: "Range",
  elliptic: "Elliptic",
  trm: "TRM Labs",
  chainalysis: "Chainalysis",
} as const satisfies Record<Extract<Integration, { family: "compliance" }>["provider"], string>;

const COMPLIANCE_DESCRIPTION_KEYS = {
  range: "Shared.integrations.complianceRangeDescription",
  elliptic: "Shared.integrations.complianceEllipticDescription",
  trm: "Shared.integrations.complianceTrmDescription",
  chainalysis: "Shared.integrations.complianceChainalysisDescription",
} as const satisfies Record<Extract<Integration, { family: "compliance" }>["provider"], MessageKey>;

function hrefWhenConfigurable(state: IntegrationDisplayState, href: string): string | null {
  return isConfigurableIntegrationDisplayState(state) ? href : null;
}

function integrationRow(
  integration: ListedIntegration,
  state: IntegrationDisplayState,
  t: Translate
): IntegrationRow {
  switch (integration.family) {
    case "custody": {
      const entry = getCustodyProviderEntry(integration.provider);
      return {
        key: `custody:${integration.provider}`,
        provider: integration.provider,
        label: entry.label,
        description: t(entry.descriptionKey),
        icon: <ProviderBrandMark size="list" mark={CUSTODY_BRAND_MARKS[integration.provider]} />,
        category: t(CUSTODY_PROVIDER_CATEGORY_DETAILS[entry.category].labelKey),
        state,
        href: hrefWhenConfigurable(state, `/dashboard/integrations/${integration.provider}`),
      };
    }
    case "rpc":
      return {
        key: `rpc:${integration.provider}`,
        provider: integration.provider,
        label: RPC_PROVIDER_LABELS[integration.provider],
        description: t("Shared.integrations.rpcProviderDescription"),
        icon: <ProviderBrandMark size="list" mark={RPC_BRAND_MARKS[integration.provider]} />,
        category: null,
        state,
        href: null,
      };
    case "ramps":
      return {
        key: `ramps:${integration.provider}`,
        provider: integration.provider,
        label: RAMP_PROVIDER_LABELS[integration.provider],
        description: t(RAMP_DESCRIPTION_KEYS[integration.provider]),
        icon: <ProviderBrandMark size="list" mark={RAMP_BRAND_MARKS[integration.provider]} />,
        category: null,
        state,
        href: null,
      };
    case "compliance":
      return {
        key: `compliance:${integration.provider}`,
        provider: integration.provider,
        label: COMPLIANCE_PROVIDER_LABELS[integration.provider],
        description: t(COMPLIANCE_DESCRIPTION_KEYS[integration.provider]),
        icon: <ProviderBrandMark size="list" mark={COMPLIANCE_BRAND_MARKS[integration.provider]} />,
        category: null,
        state,
        href: null,
      };
    default: {
      const exhaustive: never = integration;
      throw new Error(`Unknown integration family: ${String(exhaustive)}`);
    }
  }
}

/** Where a row sits in its section: custody follows the provider catalog, every other family the read. */
function sectionOrder(integration: ListedIntegration): number {
  return integration.family === "custody"
    ? CUSTODY_PROVIDER_CATALOG.findIndex((entry) => entry.id === integration.provider)
    : 0;
}

/** The integration, or null when the integrations pages do not list its family. */
function listedIntegration(integration: Integration): ListedIntegration | null {
  switch (integration.family) {
    case "custody":
    case "rpc":
    case "ramps":
    case "compliance":
      return integration;
    case "earn":
      return null;
    default: {
      const exhaustive: never = integration;
      throw new Error(`Unknown integration family: ${String(exhaustive)}`);
    }
  }
}

export function integrationSections(
  integrations: Integrations,
  t: Translate
): IntegrationSection[] {
  const listed = integrations.providers.flatMap((integration) => {
    const listedOne = listedIntegration(integration);
    if (listedOne === null) return [];
    const state = integrationDisplayState(listedOne);
    return state === null ? [] : [{ integration: listedOne, state }];
  });
  return INTEGRATION_SECTION_FAMILIES.flatMap((family): IntegrationSection[] => {
    const rows = listed
      .filter(({ integration }) => integration.family === family)
      .toSorted((a, b) => sectionOrder(a.integration) - sectionOrder(b.integration))
      .map(({ integration, state }) => integrationRow(integration, state, t));
    if (rows.length === 0) return [];
    return [
      {
        family,
        title: t(INTEGRATION_FAMILY_COPY_KEYS[family].title),
        description: t(INTEGRATION_FAMILY_COPY_KEYS[family].description),
        rows,
      },
    ];
  });
}

/** The families this deployment runs, in the catalog's order; RPC runs everywhere. */
export function integrationTabFamilies(
  flags: Pick<DashboardFlags, "custody" | "ramps" | "compliance">
): IntegrationSectionFamily[] {
  return [
    ...(flags.custody ? (["custody"] as const) : []),
    "rpc",
    ...(flags.ramps ? (["ramps"] as const) : []),
    ...(flags.compliance ? (["compliance"] as const) : []),
  ];
}

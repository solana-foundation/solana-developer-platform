import type { MessageKey } from "@/i18n/messages";

export const API_KEY_DETAIL_TABS = [
  { id: "details", labelKey: "DashboardCustody.apiKeyDetail.tabs.details" },
  { id: "configuration", labelKey: "DashboardCustody.apiKeyDetail.tabs.configuration" },
] as const satisfies readonly { id: string; labelKey: MessageKey }[];

export const API_KEY_NEW_TABS = [
  { id: "details", labelKey: "DashboardCustody.apiKeyDetail.tabs.details" },
  { id: "network", labelKey: "DashboardCustody.apiKeyDetail.tabs.network" },
] as const satisfies readonly { id: string; labelKey: MessageKey }[];

import type { MessageKey } from "@/i18n/messages";

export const API_KEY_DETAIL_TABS = [
  { id: "details", labelKey: "DashboardCustody.apiKeyDetail.tabs.details" },
  { id: "access", labelKey: "DashboardCustody.apiKeyDetail.tabs.access" },
  { id: "configuration", labelKey: "DashboardCustody.apiKeyDetail.tabs.configuration" },
] as const satisfies readonly { id: string; labelKey: MessageKey }[];

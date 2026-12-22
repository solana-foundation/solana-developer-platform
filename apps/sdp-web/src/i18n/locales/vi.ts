import type { Messages } from "@/i18n/messages";
import type { LocalizedMessages } from "@/i18n/translate";
import dashboardCustody from "@/messages/vi/dashboard-custody.json";
import dashboardEarn from "@/messages/vi/dashboard-earn.json";
import dashboardIssuance from "@/messages/vi/dashboard-issuance.json";
import dashboardPayments from "@/messages/vi/dashboard-payments.json";
import homepage from "@/messages/vi/homepage.json";
import viShared from "@/messages/vi/shared.json";
import vi from "@/messages/vi.json";

export const catalog = {
  ...vi,
  ...dashboardCustody,
  ...dashboardEarn,
  ...dashboardIssuance,
  ...dashboardPayments,
  ...homepage,
  Shared: viShared,
} satisfies LocalizedMessages<Messages>;

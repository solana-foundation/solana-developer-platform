import type { Messages } from "@/i18n/messages";
import type { LocalizedMessages } from "@/i18n/translate";
import dashboardCustody from "@/messages/pt/dashboard-custody.json";
import dashboardIssuance from "@/messages/pt/dashboard-issuance.json";
import dashboardPayments from "@/messages/pt/dashboard-payments.json";
import homepage from "@/messages/pt/homepage.json";
import ptShared from "@/messages/pt/shared.json";
import pt from "@/messages/pt.json";

export const catalog = {
  ...pt,
  ...dashboardCustody,
  ...dashboardIssuance,
  ...dashboardPayments,
  ...homepage,
  Shared: ptShared,
} satisfies LocalizedMessages<Messages>;

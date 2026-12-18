import type { Messages } from "@/i18n/messages";
import type { LocalizedMessages } from "@/i18n/translate";
import dashboardCustody from "@/messages/fr/dashboard-custody.json";
import dashboardIssuance from "@/messages/fr/dashboard-issuance.json";
import dashboardPayments from "@/messages/fr/dashboard-payments.json";
import homepage from "@/messages/fr/homepage.json";
import frShared from "@/messages/fr/shared.json";
import fr from "@/messages/fr.json";

export const catalog = {
  ...fr,
  ...dashboardCustody,
  ...dashboardIssuance,
  ...dashboardPayments,
  ...homepage,
  Shared: frShared,
} satisfies LocalizedMessages<Messages>;

import dashboardCustody from "@/messages/en/dashboard-custody.json";
import dashboardEarn from "@/messages/en/dashboard-earn.json";
import dashboardIssuance from "@/messages/en/dashboard-issuance.json";
import dashboardPayments from "@/messages/en/dashboard-payments.json";
import homepage from "@/messages/en/homepage.json";
import shared from "@/messages/en/shared.json";
import en from "@/messages/en.json";

export const englishSourceMessages = {
  ...en,
  ...dashboardCustody,
  ...dashboardEarn,
  ...dashboardIssuance,
  ...dashboardPayments,
  ...homepage,
  Shared: shared,
};

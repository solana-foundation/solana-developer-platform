import { Button } from "@sdp/ui/button";
import { ExternalLinkIcon } from "lucide-react";
import { useTranslations } from "@/i18n/provider";

export function PrivyApprovalLink() {
  const t = useTranslations();
  return (
    <Button asChild variant="secondary">
      <a
        href="https://dashboard.privy.io/apps?page=approvals"
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("DashboardPayments.onchainSend.privyInbox")}
        <ExternalLinkIcon size={16} />
      </a>
    </Button>
  );
}

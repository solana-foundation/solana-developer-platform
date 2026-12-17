"use client";

import { Button } from "@sdp/ui/button";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import useSWRImmutable from "swr/immutable";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { useTranslations } from "@/i18n/provider";
import { fetchCustodySetup } from "./custody-setup.data";

const guides = {
  privy: "https://docs.privy.io/security/implementation-guide/ip-allowlist",
  fireblocks: "https://developers.fireblocks.com/docs/whitelist-ips-for-api-keys",
};

export function CustodyAllowlist({ provider }: { provider: keyof typeof guides }) {
  const t = useTranslations();
  const [requested, setRequested] = useState(false);
  const { data, error, isValidating, mutate } = useSWRImmutable(
    requested ? custodyQueryKeys.setup() : null,
    fetchCustodySetup,
    { shouldRetryOnError: false }
  );

  if (!requested) {
    return (
      <div className="space-y-2">
        <p className="text-sm leading-5 text-secondary">{t("DashboardCustody.outboundIpHint")}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => setRequested(true)}>
          {t("DashboardCustody.showOutboundIps")}
        </Button>
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span role="alert" className="text-error">
          {t("DashboardCustody.outboundIpFailed")}
        </span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={isValidating}
          onClick={() => void mutate()}
        >
          {t("Shared.SharedComponents.retry")}
        </Button>
      </div>
    );
  }
  if (!data) return <SkeletonBlock className="h-5 w-full" />;

  return (
    <div className="space-y-2 text-sm leading-5 text-secondary">
      <p className="font-medium text-primary">
        {data.egressAddresses.length === 1
          ? t("DashboardCustody.outboundIp")
          : t("DashboardCustody.outboundIps")}
      </p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {data.egressAddresses.map((address) => (
          <li key={address} className="flex items-center gap-1 text-primary">
            {address}
            <WalletMetadataCopyButton value={address} label={address} />
          </li>
        ))}
      </ul>
      <p>
        {provider === "privy"
          ? t("DashboardCustody.privyAllowlist")
          : t("DashboardCustody.fireblocksAllowlist")}{" "}
        <a
          href={guides[provider]}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-4 hover:text-primary"
        >
          {t("DashboardCustody.ipAllowlistSetup")}
          <ExternalLinkIcon className="size-3.5" aria-hidden />
        </a>
      </p>
    </div>
  );
}

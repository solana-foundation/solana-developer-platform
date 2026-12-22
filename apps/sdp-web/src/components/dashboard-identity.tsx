"use client";

import { isAddress } from "@solana/kit";
import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { WalletAddressCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { EntityLink } from "@/components/entity-link";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { DASHBOARD_PAYMENTS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useSolanaCluster } from "@/lib/use-solana-cluster";

export type IdentityTarget =
  | { kind: "wallet" | "contact" | "strategy" | "token"; id: string }
  | { kind: "customer"; address: string }
  | { kind: "address"; address: string }
  | { kind: "signature"; signature: string };

function ExplorerLink({
  target,
  children,
}: {
  target: Extract<IdentityTarget, { kind: "address" | "signature" }>;
  children: ReactNode;
}) {
  const cluster = useSolanaCluster();
  const url =
    target.kind === "address"
      ? explorerAddressUrl(target.address, cluster)
      : explorerTxUrl(target.signature, cluster);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-w-0 max-w-full items-center gap-1 underline-offset-4 hover:underline focus-visible:underline"
    >
      <span className="min-w-0 truncate">{children}</span>
      <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0 text-tertiary" />
    </a>
  );
}

/** Only route by a reference supplied by the current project's read. A display label is never an ID. */
function IdentityLabel({ target, children }: { target: IdentityTarget; children: ReactNode }) {
  const href = useProjectHref();
  const flags = useOptionalDashboardWorkspace()?.flags;
  let path: string;
  switch (target.kind) {
    case "address":
      if (!isAddress(target.address)) return children;
      return <ExplorerLink target={target}>{children}</ExplorerLink>;
    case "signature":
      return <ExplorerLink target={target}>{children}</ExplorerLink>;
    case "customer":
      if (!flags?.markets || !flags.earn || !isAddress(target.address)) return children;
      path = earnTabHref("customers", { customers: "all", customer: target.address });
      break;
    case "wallet":
      if (!flags?.custody) return children;
      path = `/dashboard/wallets/${encodeURIComponent(target.id)}`;
      break;
    case "contact":
      if (!flags?.payments) return children;
      path = `${DASHBOARD_PAYMENTS_SUBNAV_HREFS.counterparty}/${encodeURIComponent(target.id)}`;
      break;
    case "strategy":
      if (!flags?.markets || !flags.earn) return children;
      path = earnStrategyHref(target.id);
      break;
    case "token":
      if (!flags?.issuance) return children;
      path = `/dashboard/issuance/${encodeURIComponent(target.id)}`;
      break;
  }
  return (
    <EntityLink href={href(path)} prefetch={false}>
      {children}
    </EntityLink>
  );
}

/** A secondary action above a stretched row link. Copy always uses the full public key. */
export function DashboardIdentity({
  target,
  children,
  copyAddress,
}: {
  target: IdentityTarget;
  children: ReactNode;
  copyAddress?: string;
}) {
  return (
    <span
      title={typeof children === "string" ? children : undefined}
      className="relative z-10 inline-flex max-w-full min-w-0 items-center gap-1 align-middle"
    >
      <IdentityLabel target={target}>{children}</IdentityLabel>
      {copyAddress && isAddress(copyAddress) ? (
        <WalletAddressCopyButton address={copyAddress} tooltip={copyAddress} />
      ) : null}
    </span>
  );
}

"use client";

import { isAddress } from "@solana/kit";
import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { walletHref } from "@/app/(session)/dashboard/[projectId]/activity/transaction-module-hrefs";
import { WalletAddressCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { EntityLink } from "@/components/entity-link";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { DashboardFlags } from "@/flags/dashboard";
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

type ExplorerTarget = Extract<IdentityTarget, { kind: "address" | "signature" }>;

function ExplorerLink({ target, children }: { target: ExplorerTarget; children: ReactNode }) {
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
function dashboardPath(target: Exclude<IdentityTarget, ExplorerTarget>, flags: DashboardFlags) {
  const earn = flags.markets && flags.earn;
  switch (target.kind) {
    case "customer":
      return earn && isAddress(target.address)
        ? earnTabHref("customers", { customers: "all", customer: target.address })
        : null;
    case "wallet":
      return flags.custody ? walletHref(target.id) : null;
    case "contact":
      return flags.payments
        ? `${DASHBOARD_PAYMENTS_SUBNAV_HREFS.counterparty}/${encodeURIComponent(target.id)}`
        : null;
    case "strategy":
      return earn ? earnStrategyHref(target.id) : null;
    case "token":
      return flags.issuance ? `/dashboard/issuance/${encodeURIComponent(target.id)}` : null;
  }
}

function IdentityLabel({ target, children }: { target: IdentityTarget; children: ReactNode }) {
  const href = useProjectHref();
  const flags = useOptionalDashboardWorkspace()?.flags;
  if (target.kind === "address" && !isAddress(target.address)) return children;
  if (target.kind === "address" || target.kind === "signature") {
    return <ExplorerLink target={target}>{children}</ExplorerLink>;
  }
  const path = flags && dashboardPath(target, flags);
  if (!path) return children;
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

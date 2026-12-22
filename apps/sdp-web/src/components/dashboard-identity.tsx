"use client";

import { isAddress } from "@solana/kit";
import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { z } from "zod";
import { walletHref } from "@/app/(session)/dashboard/[projectId]/activity/transaction-module-hrefs";
import { TRANSACTION_MODULE_ENABLED } from "@/app/(session)/dashboard/[projectId]/activity/transaction-modules";
import { WalletAddressCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { EntityLink } from "@/components/entity-link";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { DASHBOARD_PAYMENTS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useSolanaCluster } from "@/lib/use-solana-cluster";

const identityTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wallet"), id: z.string() }),
  z.object({ kind: z.literal("contact"), id: z.string() }),
  z.object({ kind: z.literal("strategy"), id: z.string() }),
  z.object({ kind: z.literal("token"), id: z.string() }),
  z.object({ kind: z.literal("customer"), address: z.string() }),
  z.object({ kind: z.literal("address"), address: z.string() }),
  z.object({ kind: z.literal("signature"), signature: z.string() }),
]);
export type IdentityTarget = z.infer<typeof identityTargetSchema>;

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

type RecordTarget = Exclude<IdentityTarget, ExplorerTarget>;

/** Only route by a reference supplied by the current project's read. A display label is never an ID. */
function recordPath(target: RecordTarget) {
  switch (target.kind) {
    case "customer":
      return earnTabHref("customers", { customers: "all", customer: target.address });
    case "wallet":
      return walletHref(target.id);
    case "contact":
      return `${DASHBOARD_PAYMENTS_SUBNAV_HREFS.counterparty}/${encodeURIComponent(target.id)}`;
    case "strategy":
      return earnStrategyHref(target.id);
    case "token":
      return `/dashboard/issuance/${encodeURIComponent(target.id)}`;
    default:
      return target satisfies never;
  }
}

function RecordLink({ target, children }: { target: RecordTarget; children: ReactNode }) {
  const href = useProjectHref();
  const flags = useOptionalDashboardWorkspace()?.flags;
  if (!flags) return children;
  const earn = TRANSACTION_MODULE_ENABLED.earn(flags);
  const available = {
    customer: earn,
    wallet: flags.custody,
    contact: TRANSACTION_MODULE_ENABLED.payments(flags),
    strategy: earn,
    token: TRANSACTION_MODULE_ENABLED.issuance(flags),
  } satisfies Record<RecordTarget["kind"], boolean>;
  if (!available[target.kind]) return children;
  return (
    <EntityLink
      href={href(recordPath(target))}
      prefetch={false}
      tabDetail={target.kind === "customer"}
    >
      {children}
    </EntityLink>
  );
}

function IdentityLabel({ target, children }: { target: IdentityTarget; children: ReactNode }) {
  if ("address" in target && !isAddress(target.address)) return children;
  if (target.kind === "address" || target.kind === "signature") {
    return <ExplorerLink target={target}>{children}</ExplorerLink>;
  }
  return <RecordLink target={target}>{children}</RecordLink>;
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
  const address = copyAddress ?? ("address" in target ? target.address : undefined);
  return (
    <span
      title={address ?? (typeof children === "string" ? children : undefined)}
      className="relative z-10 inline-flex max-w-full min-w-0 items-center gap-1 align-middle"
    >
      <IdentityLabel target={target}>{children}</IdentityLabel>
      {copyAddress && isAddress(copyAddress) ? (
        <WalletAddressCopyButton address={copyAddress} tooltip={copyAddress} />
      ) : null}
    </span>
  );
}

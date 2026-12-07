"use client";

import type { FireblocksProposalSummary } from "@sdp/types/fireblocks";
import { isFireblocksCancellationConfirmed } from "@sdp/types/fireblocks";
import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { useState } from "react";
import useSWR from "swr";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import {
  cancelFireblocksProposal,
  listFireblocksProposals,
} from "@/app/(session)/dashboard/[projectId]/wallets/fireblocks-proposal-actions";
import { RecordBlock } from "@/components/refresh-record";
import { useTranslations } from "@/i18n/provider";

/** What a cancellation response reports: provider-confirmed, accepted, dropped, or never sent. */
type CancelNoticeOutcome = "cancelled" | "requested" | "unconfirmed" | "failed";
function cancellationOutcome(
  status: string,
  acknowledged: boolean,
  provider: "fireblocks" | "anchorage"
): CancelNoticeOutcome {
  if (provider === "anchorage" ? status === "REJECTED" : isFireblocksCancellationConfirmed(status))
    return "cancelled";
  if (acknowledged) return "requested";
  return "unconfirmed";
}

export function FireblocksProposals({
  custodyWalletId,
  provider = "fireblocks",
}: {
  custodyWalletId: string;
  provider?: "fireblocks" | "anchorage";
}) {
  const t = useTranslations();
  const proposalText = (
    key:
      | "title"
      | "signing"
      | "transfers"
      | "cancel"
      | "confirmTitle"
      | "confirmBody"
      | "keep"
      | "requested"
      | "cancelled"
      | "unconfirmed"
      | "failed"
      | "loadFailed"
      | "loading"
      | "empty"
      | "previous"
      | "next"
  ) =>
    t(
      provider === "anchorage"
        ? `DashboardCustody.anchorageProposals.${key}`
        : `DashboardCustody.proposals.${key}`
    );

  const [kind, setKind] = useState<"signing" | "transfer">(
    provider === "anchorage" ? "transfer" : "signing"
  );
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<{
    proposal: FireblocksProposalSummary;
    key: string;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<CancelNoticeOutcome | null>(null);
  const { data, error, isLoading, isValidating, mutate } = useSWR(
    custodyQueryKeys.fireblocksProposals({ walletId: custodyWalletId, kind, offset }),
    () => listFireblocksProposals(custodyWalletId, kind, offset, provider),
    { refreshInterval: 15_000, revalidateOnFocus: true }
  );
  const inFlight = pending || isValidating;
  function noticeText(outcome: CancelNoticeOutcome): string {
    switch (outcome) {
      case "cancelled":
        return proposalText("cancelled");
      case "requested":
        return proposalText("requested");
      case "unconfirmed":
        return proposalText("unconfirmed");
      case "failed":
        return proposalText("failed");
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  }
  async function cancel() {
    if (!selected || pending) return;
    setPending(true);
    try {
      const result = await cancelFireblocksProposal(
        selected.proposal.kind,
        selected.proposal.id,
        selected.key,
        provider
      );
      setNotice(cancellationOutcome(result.proposal.status, result.acknowledged, provider));
      setSelected(null);
      await mutate().catch(() => undefined);
    } catch {
      setNotice("failed");
    } finally {
      setPending(false);
    }
  }
  return (
    <RecordBlock title={proposalText("title")}>
      <div className="flex flex-wrap gap-2">
        {(provider === "anchorage"
          ? (["transfer"] as const)
          : (["signing", "transfer"] as const)
        ).map((value) => (
          <Button
            key={value}
            type="button"
            variant="secondary"
            aria-pressed={kind === value}
            disabled={inFlight}
            onClick={() => {
              setKind(value);
              setOffset(0);
              setNotice(null);
            }}
          >
            {proposalText(value === "signing" ? "signing" : "transfers")}
          </Button>
        ))}
      </div>
      {notice ? (
        <p role="status" className="mt-3 text-body text-secondary">
          {noticeText(notice)}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-body text-critical">
          {proposalText("loadFailed")}
        </p>
      ) : null}
      {isLoading ? (
        <div
          className="mt-4 h-16 animate-pulse rounded-control bg-fill-subtle"
          role="status"
          aria-label={proposalText("loading")}
        />
      ) : null}
      {data?.proposals.length === 0 ? (
        <p className="mt-4 text-body text-tertiary">{proposalText("empty")}</p>
      ) : null}
      <ul className="mt-4 divide-y divide-border-subtle">
        {data?.proposals.map((proposal) => (
          <li key={proposal.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-all text-body text-primary">
                {proposal.transactionId ?? proposal.id}
              </p>
              <p className="text-caption text-tertiary">{proposal.status.replaceAll("_", " ")}</p>
              {proposal.cancellationRequestedAt && proposal.canCancel ? (
                <p className="text-caption text-secondary">{proposalText("requested")}</p>
              ) : null}
            </div>
            {proposal.canCancel ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setSelected({ proposal, key: crypto.randomUUID() });
                  setNotice(null);
                }}
              >
                {proposalText("cancel")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {offset > 0 || data?.hasMore ? (
        <div className="mt-3 flex gap-2">
          <Button
            type="button"
            variant="secondary"
            disabled={inFlight || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 20))}
          >
            {proposalText("previous")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={inFlight || !data?.hasMore}
            onClick={() => setOffset(offset + 20)}
          >
            {proposalText("next")}
          </Button>
        </div>
      ) : null}
      <Modal
        isOpen={selected !== null}
        onClose={() => {
          if (!pending) setSelected(null);
        }}
        ariaLabel={proposalText("confirmTitle")}
        size="sm"
      >
        <div className="space-y-5 p-6">
          <p className="text-title font-medium text-primary">{proposalText("confirmTitle")}</p>
          <p className="text-body text-secondary">{proposalText("confirmBody")}</p>
          {notice ? (
            <p role="alert" className="text-body text-critical">
              {noticeText(notice)}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-3">
            <Button
              type="button"
              variant="secondary"
              disabled={pending}
              onClick={() => setSelected(null)}
            >
              {proposalText("keep")}
            </Button>
            <Button type="button" variant="destructive" loading={pending} onClick={cancel}>
              {proposalText("cancel")}
            </Button>
          </div>
        </div>
      </Modal>
    </RecordBlock>
  );
}

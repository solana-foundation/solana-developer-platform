"use client";

import type { WalletStablecoinFaucetResponse } from "@sdp/types/custody";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { ArrowUpRight, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import {
  requestDevnetSolanaFaucetAction,
  requestDevnetStablecoinFaucetAction,
} from "@/app/(session)/dashboard/[projectId]/wallets/actions";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { useTranslations } from "@/i18n/provider";

/** Paxos's faucet has no API, so its stablecoins are a link the person follows with the address. */
const PAXOS_FAUCET_URL = "https://faucet.paxos.com";

type RequestableAsset = "sol" | WalletStablecoinFaucetResponse["asset"];
type RowState = "idle" | "pending" | "received" | "requested";

const REQUESTABLE_ROWS = [
  { asset: "sol", symbol: "SOL", detail: "solDetail" },
  { asset: "usdc", symbol: "USDC", detail: "circleDetail" },
  { asset: "eurc", symbol: "EURC", detail: "circleDetail" },
] as const satisfies readonly { asset: RequestableAsset; symbol: string; detail: string }[];

const LINKED_ROWS = ["PYUSD", "USDG"] as const;

/**
 * Devnet funds for a sandbox wallet: SOL from the cluster's airdrop, USDC and EURC through
 * Circle's faucet (both requested by SDP), and the Paxos stablecoins as a link with the address
 * to paste. Each row keeps its own state, so one asset's refusal leaves the others usable.
 */
export function GetTestFundsDialog({
  isOpen,
  onClose,
  walletId,
  walletAddress,
}: {
  isOpen: boolean;
  onClose: () => void;
  walletId: string;
  walletAddress: string;
}) {
  const t = useTranslations();
  const { mutate } = useSWRConfig();
  const [rows, setRows] = useState<Record<RequestableAsset, RowState>>({
    sol: "idle",
    usdc: "idle",
    eurc: "idle",
  });

  const setRow = (asset: RequestableAsset, state: RowState) =>
    setRows((current) => ({ ...current, [asset]: state }));

  const request = async (asset: RequestableAsset, symbol: string) => {
    setRow(asset, "pending");
    const result =
      asset === "sol"
        ? await requestDevnetSolanaFaucetAction(walletId)
        : await requestDevnetStablecoinFaucetAction(walletId, asset);
    if (result.status === "error") {
      setRow(asset, "idle");
      toast.error(t("DashboardCustody.devnetFaucetFailed"), {
        description: result.message,
        position: "bottom-right",
      });
      return;
    }
    // SOL is confirmed before the action returns; Circle sends on its own schedule.
    setRow(asset, asset === "sol" ? "received" : "requested");
    void mutate(custodyQueryKeys.isWalletLiveDataKey);
    if (asset !== "sol") {
      toast.success(t("DashboardCustody.testFunds.stablecoinRequested", { asset: symbol }), {
        position: "bottom-right",
      });
    }
  };

  const copyAddress = async () => {
    await navigator.clipboard.writeText(walletAddress);
    toast.success(t("DashboardCustody.testFunds.addressCopied"), { position: "bottom-right" });
  };

  const isPending = Object.values(rows).includes("pending");

  return (
    <Modal
      isOpen={isOpen}
      ariaLabel={t("DashboardCustody.testFunds.title")}
      onClose={onClose}
      closeDisabled={isPending}
      size="md"
    >
      <div className="flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-1.5">
          <h2 className="font-medium text-lg text-primary">
            {t("DashboardCustody.testFunds.title")}
          </h2>
          <p className="text-secondary text-sm">{t("DashboardCustody.testFunds.description")}</p>
        </div>

        <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-default">
          {REQUESTABLE_ROWS.map(({ asset, symbol, detail }) => {
            const state = rows[asset];
            return (
              <li key={asset} className="flex items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="text-primary text-sm">{symbol}</span>
                  <span className="text-tertiary text-xs">
                    {t(`DashboardCustody.testFunds.${detail}`)}
                  </span>
                </div>
                {state === "received" || state === "requested" ? (
                  <Badge variant="success">{t(`DashboardCustody.testFunds.${state}`)}</Badge>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant={asset === "sol" ? "default" : "secondary"}
                    loading={state === "pending"}
                    disabled={isPending && state !== "pending"}
                    onClick={() => void request(asset, symbol)}
                    aria-label={`${t("DashboardCustody.testFunds.request")} ${symbol}`}
                  >
                    {t("DashboardCustody.testFunds.request")}
                  </Button>
                )}
              </li>
            );
          })}
          {LINKED_ROWS.map((symbol) => (
            <li key={symbol} className="flex items-center gap-3 px-4 py-3">
              <div className="flex min-w-0 grow flex-col gap-0.5">
                <span className="text-primary text-sm">{symbol}</span>
                <span className="text-tertiary text-xs">
                  {t("DashboardCustody.testFunds.paxosDetail")}
                </span>
              </div>
              <Button asChild size="sm" variant="ghost">
                <a
                  href={PAXOS_FAUCET_URL}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${t("DashboardCustody.testFunds.openFaucet")} ${symbol}`}
                >
                  {t("DashboardCustody.testFunds.openFaucet")}
                  <ArrowUpRight className="size-3.5" />
                </a>
              </Button>
            </li>
          ))}
        </ul>

        <div className="flex items-center gap-2 rounded-md bg-fill px-3 py-2">
          <span className="shrink-0 text-tertiary text-xs">
            {t("DashboardCustody.testFunds.walletAddress")}
          </span>
          <span className="min-w-0 grow truncate text-primary text-sm">{walletAddress}</span>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            onClick={() => void copyAddress()}
            aria-label={t("DashboardCustody.testFunds.copyAddress")}
          >
            <Copy className="size-4" />
          </Button>
        </div>

        <div className="flex justify-end">
          <Button type="button" variant="secondary" onClick={onClose} disabled={isPending}>
            {t("DashboardCustody.testFunds.done")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

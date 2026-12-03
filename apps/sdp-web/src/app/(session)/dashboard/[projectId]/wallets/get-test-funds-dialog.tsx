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

/** Circle's public faucet, where a person can request by hand when its API is not open to SDP. */
const CIRCLE_FAUCET_URL = "https://faucet.circle.com";

type RequestableAsset = "sol" | WalletStablecoinFaucetResponse["asset"];
/** `unavailable`: the issuer's faucet API is closed to this deployment; the row links out. */
type RowState = "idle" | "pending" | "received" | "requested" | "unavailable";

const ROWS = [
  { asset: "sol", symbol: "SOL", detail: "solDetail" },
  { asset: "usdc", symbol: "USDC", detail: "circleDetail" },
  { asset: "eurc", symbol: "EURC", detail: "circleDetail" },
  { asset: "pyusd", symbol: "PYUSD", detail: "paxosDetail" },
  { asset: "usdg", symbol: "USDG", detail: "paxosDetail" },
] as const satisfies readonly { asset: RequestableAsset; symbol: string; detail: string }[];

/**
 * Devnet funds for a sandbox wallet: SOL from the cluster's airdrop, USDC and EURC from Circle's
 * faucet, PYUSD and USDG from Paxos's, each requested by SDP. Each row keeps its own state, so
 * one asset's refusal leaves the others usable; a Circle row whose API is closed to this
 * deployment turns into a link to Circle's site, with the address to paste.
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
    pyusd: "idle",
    usdg: "idle",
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
      if ("unavailable" in result && result.unavailable) {
        setRow(asset, "unavailable");
        return;
      }
      setRow(asset, "idle");
      toast.error(t("DashboardCustody.devnetFaucetFailed"), {
        description: result.message,
        position: "bottom-right",
      });
      return;
    }
    // SOL is confirmed before the action returns; an issuer sends on its own schedule.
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
          {ROWS.map(({ asset, symbol, detail }) => {
            const state = rows[asset];
            return (
              <li key={asset} className="flex items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="text-primary text-sm">{symbol}</span>
                  <span className="text-tertiary text-xs">
                    {state === "unavailable"
                      ? t("DashboardCustody.testFunds.circleUnavailable")
                      : t(`DashboardCustody.testFunds.${detail}`)}
                  </span>
                </div>
                {state === "received" || state === "requested" ? (
                  <Badge variant="success">{t(`DashboardCustody.testFunds.${state}`)}</Badge>
                ) : state === "unavailable" ? (
                  <Button asChild size="sm" variant="ghost">
                    <a
                      href={CIRCLE_FAUCET_URL}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`${t("DashboardCustody.testFunds.openFaucet")} ${symbol}`}
                    >
                      {t("DashboardCustody.testFunds.openFaucet")}
                      <ArrowUpRight className="size-3.5" />
                    </a>
                  </Button>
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

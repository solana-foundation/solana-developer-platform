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

type RequestableAsset = "sol" | WalletStablecoinFaucetResponse["asset"];
/** `fallback`: SDP's request failed (a limit, an outage, an API closed to SDP); the row links out. */
type RowState =
  | { state: "idle" | "pending" | "received" | "requested" }
  | { state: "fallback"; reason: string };

/** Each token's own faucet site: where a person requests by hand when SDP's request fails. */
const ROWS = [
  { asset: "sol", symbol: "SOL", detail: "solDetail", site: "https://faucet.solana.com" },
  { asset: "usdc", symbol: "USDC", detail: "circleDetail", site: "https://faucet.circle.com" },
  { asset: "eurc", symbol: "EURC", detail: "circleDetail", site: "https://faucet.circle.com" },
  { asset: "pyusd", symbol: "PYUSD", detail: "paxosDetail", site: "https://faucet.paxos.com" },
  { asset: "usdg", symbol: "USDG", detail: "paxosDetail", site: "https://faucet.paxos.com" },
] as const satisfies readonly {
  asset: RequestableAsset;
  symbol: string;
  detail: string;
  site: string;
}[];

const IDLE: RowState = { state: "idle" };

/**
 * Devnet funds for a sandbox wallet: SOL from the cluster's airdrop, USDC and EURC from Circle's
 * faucet, PYUSD and USDG from Paxos's, each requested by SDP. Each row keeps its own state, so
 * one asset's refusal leaves the others usable. A refused request, whatever the cause (a faucet's
 * limit, an outage, Circle's API closed to SDP), turns that row into a link to the token's own
 * faucet site with the reason, and the address below to paste there.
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
    sol: IDLE,
    usdc: IDLE,
    eurc: IDLE,
    pyusd: IDLE,
    usdg: IDLE,
  });

  const setRow = (asset: RequestableAsset, state: RowState) =>
    setRows((current) => ({ ...current, [asset]: state }));

  const request = async (asset: RequestableAsset, symbol: string) => {
    setRow(asset, { state: "pending" });
    const result =
      asset === "sol"
        ? await requestDevnetSolanaFaucetAction(walletId)
        : await requestDevnetStablecoinFaucetAction(walletId, asset);
    if (result.status === "error") {
      setRow(asset, { state: "fallback", reason: result.message });
      return;
    }
    // SOL is confirmed before the action returns; an issuer sends on its own schedule.
    setRow(asset, { state: asset === "sol" ? "received" : "requested" });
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

  const isPending = Object.values(rows).some((row) => row.state === "pending");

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
          {ROWS.map(({ asset, symbol, detail, site }) => {
            const row = rows[asset];
            const { state } = row;
            return (
              <li key={asset} className="flex items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="text-primary text-sm">{symbol}</span>
                  {row.state === "fallback" ? (
                    <span className="text-tertiary text-xs">
                      {row.reason} {t("DashboardCustody.testFunds.useFaucetSite")}
                    </span>
                  ) : (
                    <span className="text-tertiary text-xs">
                      {t(`DashboardCustody.testFunds.${detail}`)}
                    </span>
                  )}
                </div>
                {state === "received" || state === "requested" ? (
                  <Badge variant="success">{t(`DashboardCustody.testFunds.${state}`)}</Badge>
                ) : state === "fallback" ? (
                  <Button asChild size="sm" variant="ghost">
                    <a
                      href={site}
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

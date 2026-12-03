"use client";

import type { WalletFaucetAsset } from "@sdp/types/custody";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { ArrowUpRight, Copy } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import {
  requestDevnetSolanaFaucetAction,
  requestDevnetStablecoinFaucetAction,
} from "@/app/(session)/dashboard/[projectId]/wallets/actions";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { useTranslations } from "@/i18n/provider";

/**
 * The dialog's own view of one row, not a status the API returns. `received`: SOL confirmed;
 * `requested`: sent on, not yet seen on chain (any stablecoin, or SOL that outlived the API's
 * wait); `fallback`: SDP's request failed (a limit, an outage, an API closed to SDP, a lost
 * connection), so the row links out.
 */
type RowState =
  | { state: "idle" | "pending" | "received" | "requested" }
  | { state: "fallback"; reason: string };

/** Each token's own faucet site: where a person requests by hand when SDP's request fails. */
const ROWS = [
  {
    asset: "sol",
    token: WELL_KNOWN_TOKENS.SOL,
    detail: "solDetail",
    site: "https://faucet.solana.com",
  },
  {
    asset: "usdc",
    token: WELL_KNOWN_TOKENS.USDC,
    detail: "circleDetail",
    site: "https://faucet.circle.com",
  },
  {
    asset: "eurc",
    token: WELL_KNOWN_TOKENS.EURC,
    detail: "circleDetail",
    site: "https://faucet.circle.com",
  },
  {
    asset: "pyusd",
    token: WELL_KNOWN_TOKENS.PYUSD,
    detail: "paxosDetail",
    site: "https://faucet.paxos.com",
  },
  {
    asset: "usdg",
    token: WELL_KNOWN_TOKENS.USDG,
    detail: "paxosDetail",
    site: "https://faucet.paxos.com",
  },
] as const satisfies readonly {
  asset: WalletFaucetAsset;
  token: { symbol: string };
  detail: string;
  site: string;
}[];

const IDLE: RowState = { state: "idle" };
const INITIAL_ROWS: Record<WalletFaucetAsset, RowState> = {
  sol: IDLE,
  usdc: IDLE,
  eurc: IDLE,
  pyusd: IDLE,
  usdg: IDLE,
};

/**
 * When to re-read the wallet's balances after a request SDP could not wait on: an issuer sends on
 * its own schedule, usually within a minute. Bounded, so an issuer that never delivers stops it.
 */
export const BALANCE_WATCH_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

/**
 * Devnet funds for a sandbox wallet: SOL from the cluster's airdrop, USDC and EURC from Circle's
 * faucet, PYUSD and USDG from Paxos's, each requested by SDP. Each row keeps its own state, so
 * one asset's refusal leaves the others usable. A refused request, whatever the cause, turns
 * that row into a link to the token's own faucet site with the reason, and the address below to
 * paste there. Closing the dialog resets the rows, so reopening it can request again.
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
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const [rows, setRows] = useState(INITIAL_ROWS);
  // Bumped by each request SDP could not wait on; restarts the balance watch below.
  const [watch, setWatch] = useState(0);

  useEffect(() => {
    if (watch === 0) return;
    const timers = BALANCE_WATCH_DELAYS_MS.map((delay) =>
      setTimeout(() => {
        router.refresh();
        void mutate(custodyQueryKeys.isWalletLiveDataKey);
      }, delay)
    );
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [watch, router, mutate]);

  const setRow = (asset: WalletFaucetAsset, state: RowState) =>
    setRows((current) => ({ ...current, [asset]: state }));

  const requestAsset = async (asset: WalletFaucetAsset): Promise<RowState> => {
    if (asset === "sol") {
      const result = await requestDevnetSolanaFaucetAction(walletId);
      if (result.status === "error") return { state: "fallback", reason: result.message };
      return { state: result.confirmed ? "received" : "requested" };
    }
    const result = await requestDevnetStablecoinFaucetAction(walletId, asset);
    if (result.status === "error") return { state: "fallback", reason: result.message };
    return { state: "requested" };
  };

  const request = async (asset: WalletFaucetAsset, symbol: string) => {
    setRow(asset, { state: "pending" });
    let next: RowState;
    try {
      next = await requestAsset(asset);
    } catch {
      // A rejected server action (a lost connection): the row must not stay pending.
      next = { state: "fallback", reason: t("DashboardCustody.testFunds.requestFailed") };
    }
    setRow(asset, next);
    if (next.state === "fallback") return;
    void mutate(custodyQueryKeys.isWalletLiveDataKey);
    if (next.state === "requested") setWatch((count) => count + 1);
    if (asset !== "sol") {
      toast.success(t("DashboardCustody.testFunds.stablecoinRequested", { asset: symbol }), {
        position: "bottom-right",
      });
    }
  };

  const close = () => {
    setRows(INITIAL_ROWS);
    onClose();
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
      onClose={close}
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
          {ROWS.map(({ asset, token, detail, site }) => {
            const row = rows[asset];
            return (
              <li key={asset} className="flex items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="text-primary text-sm">{token.symbol}</span>
                  <span className="text-tertiary text-xs">
                    {row.state === "fallback"
                      ? `${row.reason} ${t("DashboardCustody.testFunds.useFaucetSite")}`
                      : t(`DashboardCustody.testFunds.${detail}`)}
                  </span>
                </div>
                <RowAction
                  row={row}
                  symbol={token.symbol}
                  site={site}
                  isPrimary={asset === "sol"}
                  isBlocked={isPending}
                  onRequest={() => void request(asset, token.symbol)}
                />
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
          <Button type="button" variant="secondary" onClick={close} disabled={isPending}>
            {t("DashboardCustody.testFunds.done")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** What a row offers: a request button, the outcome, or a link to the token's own faucet. */
function RowAction({
  row,
  symbol,
  site,
  isPrimary,
  isBlocked,
  onRequest,
}: {
  row: RowState;
  symbol: string;
  site: string;
  isPrimary: boolean;
  /** Another row's request is running. */
  isBlocked: boolean;
  onRequest: () => void;
}) {
  const t = useTranslations();
  switch (row.state) {
    case "idle":
    case "pending":
      return (
        <Button
          type="button"
          size="sm"
          variant={isPrimary ? "default" : "secondary"}
          loading={row.state === "pending"}
          disabled={isBlocked && row.state === "idle"}
          onClick={onRequest}
          aria-label={`${t("DashboardCustody.testFunds.request")} ${symbol}`}
        >
          {t("DashboardCustody.testFunds.request")}
        </Button>
      );
    case "received":
    case "requested":
      return <Badge variant="success">{t(`DashboardCustody.testFunds.${row.state}`)}</Badge>;
    case "fallback":
      return (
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
      );
    default: {
      const unreachable: never = row;
      return unreachable;
    }
  }
}

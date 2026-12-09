"use client";

import {
  WALLET_FAUCET_ASSETS,
  WALLET_STABLECOIN_FAUCET_ISSUERS,
  WALLET_STABLECOIN_FAUCET_SITES,
  type WalletFaucetAsset,
} from "@sdp/types/custody";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { ArrowUpRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import {
  readDevnetFaucetAssetsAction,
  requestDevnetFaucetAction,
} from "@/app/(session)/dashboard/[projectId]/wallets/actions";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { BALANCE_WATCH_DELAYS_MS } from "@/app/(session)/dashboard/[projectId]/wallets/test-funds-balance-watch";
import { WalletAddressCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { useTranslations } from "@/i18n/provider";
import { useModalFocus } from "@/lib/use-modal-focus";

/**
 * The dialog's own view of one row, not a status the API returns. `received`: SOL confirmed;
 * `requested`: sent on, not yet seen on chain (any stablecoin, or SOL that outlived the API's
 * wait); `later`: a limit refused it, or the faucet timed out and may still send, so the row
 * gives the reason and no link; `fallback`: SDP's request failed otherwise (an outage, an API
 * closed to SDP), so the row links out; `unknown`: the answer was lost (a dropped connection)
 * after the request may have reached the faucet, so the row offers no second request and the
 * balance is watched; `site`: this deployment does not request the token (no Circle key), so the
 * row links out from the start.
 */
type RowState =
  | { state: "idle" | "pending" | "received" | "requested" | "unknown" | "site" }
  | { state: "later" | "fallback"; reason: string };

/** The airdrop's own site, where a person requests SOL by hand when SDP's request fails. */
const SOL_FAUCET = {
  token: WELL_KNOWN_TOKENS.SOL,
  detail: "solDetail",
  site: "https://faucet.solana.com",
} as const;

/**
 * What a row shows for `asset`: its token, the line under it, and the site to request it by hand.
 * A stablecoin's come from the issuer the API asks, so the two cannot name different faucets.
 */
function faucetOf(asset: WalletFaucetAsset) {
  if (asset === "sol") return SOL_FAUCET;
  const issuer = WALLET_STABLECOIN_FAUCET_ISSUERS[asset];
  return {
    token: WELL_KNOWN_TOKENS[issuer.token],
    detail: `${issuer.name}Detail`,
    site: WALLET_STABLECOIN_FAUCET_SITES[issuer.name],
  } as const;
}

const IDLE: RowState = { state: "idle" };
const INITIAL_ROWS = {
  sol: IDLE,
  usdc: IDLE,
  eurc: IDLE,
  pyusd: IDLE,
  usdg: IDLE,
} as const satisfies Record<WalletFaucetAsset, RowState>;

/**
 * Devnet funds for a sandbox wallet: SOL from the cluster's airdrop, USDC and EURC from Circle's
 * faucet, PYUSD and USDG from Paxos's, each requested by SDP. Each row keeps its own state, so
 * one asset's refusal leaves the others usable. A limit or a timeout says to retry later; any other refusal
 * turns that row into a link to the token's own faucet site with the reason, and the address
 * below to paste there. Closing the dialog resets the rows, so reopening it can request again.
 */
export function GetTestFundsDialog({
  isOpen,
  onClose,
  walletId,
  walletAddress,
  triggerId = walletId,
}: {
  isOpen: boolean;
  onClose: () => void;
  walletId: string;
  walletAddress: string;
  /**
   * The `data-test-funds-trigger` value on the element that gets focus back if the one that
   * opened the dialog is gone. Defaults to the wallet's id; a surface that renders the same
   * wallet's trigger twice (the overview's card and list layouts) passes one of its own.
   */
  triggerId?: string;
}) {
  const t = useTranslations();
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const [rows, setRows] = useState<Record<WalletFaucetAsset, RowState>>(INITIAL_ROWS);
  // Bumped by each request SDP could not wait on; restarts the balance watch below.
  const [watch, setWatch] = useState(0);

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (watch > 0) {
      for (const delay of BALANCE_WATCH_DELAYS_MS) {
        timers.push(
          setTimeout(() => {
            router.refresh();
            void mutate(custodyQueryKeys.isWalletLiveDataKey);
          }, delay)
        );
      }
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [watch, router, mutate]);

  const setRow = (asset: WalletFaucetAsset, state: RowState) =>
    setRows((current) => ({ ...current, [asset]: state }));

  const requestAsset = async (asset: WalletFaucetAsset): Promise<RowState> => {
    const result = await requestDevnetFaucetAction(walletId, asset);
    if (result.status === "error") {
      return { state: result.retryLater ? "later" : "fallback", reason: result.message };
    }
    return { state: result.asset === "sol" && result.confirmed ? "received" : "requested" };
  };

  const request = async (asset: WalletFaucetAsset) => {
    setRow(asset, { state: "pending" });
    let next: RowState;
    try {
      next = await requestAsset(asset);
    } catch {
      // A rejected server action (a lost connection): the faucet may have sent already, so the
      // row offers no second request and the balance is watched instead.
      next = { state: "unknown" };
    }
    setRow(asset, next);
    if (next.state !== "received" && next.state !== "requested" && next.state !== "unknown") {
      return;
    }
    void mutate(custodyQueryKeys.isWalletLiveDataKey);
    if (next.state !== "received") setWatch((count) => count + 1);
  };

  const close = () => {
    setRows(INITIAL_ROWS);
    onClose();
  };

  const isPending = Object.values(rows).some((row) => row.state === "pending");
  // Read once the dialog opens; until it answers, or if it fails, every row offers Request. The
  // list follows the deployment's settings alone, so nothing refreshes it during the session.
  const { data: requestable } = useSWR(
    isOpen ? custodyQueryKeys.faucetAssets() : null,
    readDevnetFaucetAssetsAction,
    { revalidateIfStale: false, revalidateOnFocus: false, revalidateOnReconnect: false }
  );
  const rowOf = (asset: WalletFaucetAsset): RowState =>
    rows[asset].state === "idle" && requestable && !requestable.includes(asset)
      ? { state: "site" }
      : rows[asset];

  return (
    <Modal
      isOpen={isOpen}
      ariaLabel={t("DashboardCustody.testFunds.title")}
      onClose={close}
      closeDisabled={isPending}
      size="md"
    >
      <FocusScope walletId={walletId} triggerId={triggerId}>
        <div className="flex flex-col gap-1.5">
          <h2 data-test-funds-heading tabIndex={-1} className="font-medium text-lg text-primary">
            {t("DashboardCustody.testFunds.title")}
          </h2>
          <p className="text-secondary text-sm">{t("DashboardCustody.testFunds.description")}</p>
        </div>

        <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-default">
          {WALLET_FAUCET_ASSETS.map((asset) => {
            const { token, detail, site } = faucetOf(asset);
            const row = rowOf(asset);
            return (
              <li key={asset} className="flex items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="text-primary text-sm">{token.symbol}</span>
                  <span className="text-tertiary text-xs">
                    {rowDetail(row, t(`DashboardCustody.testFunds.${detail}`), t)}
                  </span>
                </div>
                <RowAction
                  row={row}
                  symbol={token.symbol}
                  site={site}
                  isPrimary={asset === "sol"}
                  isBlocked={isPending}
                  onRequest={() => void request(asset)}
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
          <WalletAddressCopyButton address={walletAddress} />
        </div>

        <div className="flex justify-end">
          <Button type="button" variant="secondary" onClick={close} disabled={isPending}>
            {t("DashboardCustody.testFunds.done")}
          </Button>
        </div>
      </FocusScope>
    </Modal>
  );
}

/** The line under a row's symbol: the faucet's description until a refusal replaces it. */
function rowDetail(
  row: RowState,
  description: string,
  t: ReturnType<typeof useTranslations>
): string {
  switch (row.state) {
    case "idle":
    case "pending":
    case "received":
    case "requested":
      return description;
    case "site":
      return `${description} · ${t("DashboardCustody.testFunds.requestOnSite")}`;
    case "unknown":
      return t("DashboardCustody.testFunds.outcomeUnknown");
    case "later":
      return row.reason;
    case "fallback":
      return `${row.reason} ${t("DashboardCustody.testFunds.useFaucetSite")}`;
    default: {
      const unreachable: never = row;
      return unreachable;
    }
  }
}

/**
 * Mounted only while the modal shows: moves focus to the heading, keeps Tab inside the dialog,
 * and hands focus back to the trigger on close.
 */
function FocusScope({
  walletId,
  triggerId,
  children,
}: {
  walletId: string;
  triggerId: string;
  children: ReactNode;
}) {
  const focusRef = useModalFocus({
    focusKey: walletId,
    initialFocusSelector: "[data-test-funds-heading]",
    fallbackAttribute: "data-test-funds-trigger",
    fallbackValue: triggerId,
  });
  return (
    <div ref={focusRef} className="flex flex-col gap-5 p-6">
      {children}
    </div>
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
          aria-label={t("DashboardCustody.testFunds.requestToken", { symbol })}
        >
          {t("DashboardCustody.testFunds.request")}
        </Button>
      );
    case "received":
    case "requested":
      return <Badge variant="success">{t(`DashboardCustody.testFunds.${row.state}`)}</Badge>;
    case "later":
      return <Badge variant="warning">{t("DashboardCustody.testFunds.tryLater")}</Badge>;
    case "unknown":
      return <Badge variant="warning">{t("DashboardCustody.testFunds.unconfirmed")}</Badge>;
    case "site":
    case "fallback":
      return (
        <Button asChild size="sm" variant="ghost">
          <a
            href={site}
            target="_blank"
            rel="noreferrer"
            aria-label={t("DashboardCustody.testFunds.openTokenFaucet", { symbol })}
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

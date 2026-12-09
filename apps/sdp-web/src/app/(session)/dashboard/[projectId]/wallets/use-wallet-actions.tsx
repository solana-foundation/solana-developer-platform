"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { checkWalletSignerMemoAction } from "@/app/(session)/dashboard/[projectId]/wallets/actions";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";

/** A signer check that passed in this session; the API keeps no record of one. */
export interface WalletOwnershipProof {
  at: string;
  signature: string;
}

/**
 * A wallet's quick actions, shared by the actions menu and the wallet's page: prove ownership (a
 * memo signed in simulation, reported by toast), and whether the Get test funds dialog is offered.
 */
export function useWalletActions({
  walletId,
  supportsSignerCheck = true,
  isRuntimeExecutionAllowed,
}: {
  walletId: string;
  supportsSignerCheck?: boolean;
  /** False for a restricted wallet, which cannot sign and so is never offered test funds. */
  isRuntimeExecutionAllowed: boolean;
}) {
  const t = useTranslations();
  const { dashboardAccess, sandboxProject, sdpEnvironment } = useDashboardWorkspace();
  const [isBusy, startTransition] = useTransition();
  const [lastProof, setLastProof] = useState<WalletOwnershipProof | null>(null);
  const canRunSignerCheck =
    supportsSignerCheck && dashboardAccess.capabilities.canUseWalletSignerCheck;

  const runSignerCheck = () => {
    if (!sandboxProject) {
      toast.error(t("DashboardCustody.sandboxProjectUnavailable"), {
        position: "bottom-right",
      });
      return;
    }

    const toastId = toast.loading(t("DashboardCustody.sendingSignerCheck"), {
      position: "bottom-right",
    });

    startTransition(() => {
      void (async () => {
        const result = await checkWalletSignerMemoAction(walletId).catch((error) => ({
          status: "error" as const,
          message: error instanceof Error ? error.message : t("DashboardCustody.signerCheckFailed"),
        }));

        if (result.status === "success") {
          setLastProof({ at: new Date().toISOString(), signature: result.signature });
          // The check is verified in simulation and never broadcast, so there
          // is no on-chain transaction to link — an explorer URL for this
          // signature would always 404.
          toast.success(t("DashboardCustody.signerCheckSent"), {
            id: toastId,
            description: t("DashboardCustody.memoTransactionSubmitted"),
            position: "bottom-right",
          });
          return;
        }

        toast.error(t("DashboardCustody.signerCheckFailed"), {
          id: toastId,
          description: result.message,
          position: "bottom-right",
        });
      })();
    });
  };

  // The faucets fund devnet, so only a sandbox project's wallets that can sign are offered test funds.
  const offersTestFunds = sdpEnvironment === "sandbox" && isRuntimeExecutionAllowed;
  const canRequestTestFunds = dashboardAccess.capabilities.canUseWalletFaucet;

  return {
    isBusy,
    canRunSignerCheck,
    runSignerCheck,
    offersTestFunds,
    canRequestTestFunds,
    lastProof,
  };
}

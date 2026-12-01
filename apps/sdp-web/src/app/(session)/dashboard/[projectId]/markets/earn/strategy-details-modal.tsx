"use client";

import { Modal } from "@sdp/ui/modal";
import type { ReactNode } from "react";
import { useTranslations } from "@/i18n/provider";
import { useModalFocus } from "@/lib/use-modal-focus";
import { STRATEGY_DETAILS_MODAL_FRAME } from "./earn-modal";

/** One stable frame for every tab; only its content scrolls on smaller screens. */
export function StrategyDetailsModal({
  detailsId,
  name,
  onClose,
  children,
  action,
}: {
  detailsId: string;
  name: string;
  onClose: () => void;
  children: ReactNode;
  action?: ReactNode;
}) {
  const t = useTranslations();
  return (
    <Modal
      {...STRATEGY_DETAILS_MODAL_FRAME}
      isOpen
      ariaLabel={t("DashboardMarkets.strategyDetails.title", { name })}
      onClose={onClose}
    >
      <StrategyDetailsModalContent detailsId={detailsId} name={name} action={action}>
        {children}
      </StrategyDetailsModalContent>
    </Modal>
  );
}

/** Mount focus management with the portal contents, after the modal is ready. */
function StrategyDetailsModalContent({
  detailsId,
  name,
  children,
  action,
}: {
  detailsId: string;
  name: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const focusRef = useModalFocus({
    focusKey: detailsId,
    initialFocusSelector: "[data-details-heading]",
    fallbackAttribute: "data-earn-details-id",
    fallbackValue: detailsId,
  });
  return (
    <div ref={focusRef} id={detailsId} className="flex min-h-0 flex-1 flex-col">
      <StrategyDetailsContent name={name} action={action}>
        {children}
      </StrategyDetailsContent>
    </div>
  );
}

/** Content only: an existing action dialog can show these details without a second portal. */
export function StrategyDetailsContent({
  name,
  children,
  action,
}: {
  name: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <>
      <header className="shrink-0 px-6 pt-6 pb-5">
        <h2
          data-details-heading
          tabIndex={-1}
          className="break-words pr-8 text-subheading font-medium text-primary outline-none"
        >
          {name}
        </h2>
      </header>
      {children}
      {action ? (
        <footer className="flex shrink-0 justify-end border-t border-border-subtle px-6 py-4">
          {action}
        </footer>
      ) : null}
    </>
  );
}

"use client";

import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { QrCodeIcon } from "lucide-react";
import { useState } from "react";
import { WalletAddressCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { SolanaQrCode } from "@/components/solana-qr-code";
import { useTranslations } from "@/i18n/provider";
import { useModalFocus } from "@/lib/use-modal-focus";

const QR_SIZE = 224;

/**
 * Opens a wallet's address as a QR code, so it can be scanned to send funds to it. The code
 * encodes the bare address, as the ramps deposit panel's does.
 */
export function WalletAddressQrButton({
  address,
  walletName,
  size = "icon-sm",
  className,
}: {
  address: string;
  walletName: string;
  size?: "icon-xs" | "icon-sm";
  className?: string;
}) {
  const t = useTranslations();
  const [isOpen, setIsOpen] = useState(false);
  const label = t("DashboardCustody.showAddressQr", { wallet: walletName });
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size={size}
        aria-label={label}
        title={label}
        onClick={() => setIsOpen(true)}
        data-wallet-address-qr={address}
        className={className}
      >
        <QrCodeIcon className={size === "icon-xs" ? "size-3" : "size-4.5"} />
      </Button>
      <Modal
        isOpen={isOpen}
        ariaLabel={t("DashboardCustody.addressQrTitle", { wallet: walletName })}
        onClose={() => setIsOpen(false)}
        size="md"
      >
        {isOpen ? <AddressQrContent address={address} walletName={walletName} /> : null}
      </Modal>
    </>
  );
}

function AddressQrContent({ address, walletName }: { address: string; walletName: string }) {
  const t = useTranslations();
  const focusRef = useModalFocus({
    focusKey: address,
    initialFocusSelector: "[data-address-qr-heading]",
    fallbackAttribute: "data-wallet-address-qr",
    fallbackValue: address,
  });
  return (
    <div ref={focusRef} className="flex flex-col items-center gap-5 p-6">
      {/* Clear of the modal's Close button (40px at 16px from the corner); long names wrap. */}
      <h2
        data-address-qr-heading
        tabIndex={-1}
        className="self-stretch pr-10 break-words font-medium text-lg text-primary"
      >
        {t("DashboardCustody.addressQrTitle", { wallet: walletName })}
      </h2>
      {/* White plate in both themes, so a scanner reads dark modules on light. */}
      <div className="rounded-control bg-white p-3">
        <SolanaQrCode
          url={address}
          size={QR_SIZE}
          label={t("DashboardCustody.addressQrLabel", { wallet: walletName })}
        />
      </div>
      {/* The medium dialog at the meta size fits a 44-character address (about 24em) on one line
          beside its copy button; a phone breaks it into two even lines rather than overflow. */}
      <div className="flex w-full min-w-0 items-center justify-center gap-1">
        <span className="min-w-0 break-all text-balance text-center text-meta text-secondary tabular-nums">
          {address}
        </span>
        <WalletAddressCopyButton address={address} />
      </div>
    </div>
  );
}

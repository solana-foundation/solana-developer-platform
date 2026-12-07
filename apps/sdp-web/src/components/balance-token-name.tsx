"use client";

import { balanceTokenLabel } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { useEarnReceiptTokens } from "@/lib/earn-receipt-tokens";

/**
 * A balance row's token name for a server-rendered list. A token that is neither well known nor
 * issued by the project takes its Earn strategy's name when it is one of SDP's receipt tokens,
 * since its own symbol is whatever its mint reports.
 *
 * @param props.mint - The balance's mint.
 * @param props.name - The name the server resolved for it.
 * @param props.named - Whether that name is authoritative (a well-known or issued token).
 */
export function BalanceTokenName({
  mint,
  name,
  named,
  className,
}: {
  mint: string;
  name: string;
  named: boolean;
  className?: string;
}) {
  const receiptTokens = useEarnReceiptTokens();
  const shown = named ? name : (receiptTokens.get(mint) ?? name);
  return (
    <span className={className} title={shown}>
      {balanceTokenLabel(shown)}
    </span>
  );
}

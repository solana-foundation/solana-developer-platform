import { decimalScale, isDecimalString } from "@sdp/solana/amount";
import { operationAmountSchema } from "@sdp/types/operations";
import { z } from "zod";
import type { useTranslations } from "@/i18n/provider";
import { canonicalDecimalAmount } from "@/lib/idempotency";
import { isPositiveDecimal } from "./earn-decimal";

/** Normalize the amount before both the request and its retry key are built. */
export const earnAmountSchema = z
  .string()
  .trim()
  .transform(canonicalDecimalAmount)
  .pipe(operationAmountSchema.shape.value)
  .refine(isPositiveDecimal);

/** Keep excess digits visible for correction, including on paste. */
export function earnAmountError(
  amount: string,
  error: string | undefined,
  decimals: number | undefined,
  t: ReturnType<typeof useTranslations>
): string | undefined {
  const value = canonicalDecimalAmount(amount.trim());
  if (decimals !== undefined && isDecimalString(value) && decimalScale(value) > decimals)
    return t("DashboardEarn.deposit.vaultAmountPrecision", { decimals });
  if (error === undefined) return undefined;
  if (value === "") return t("DashboardEarn.core.positiveAmount");
  return isDecimalString(value) && value !== "0"
    ? t("DashboardEarn.core.amountOutOfRange")
    : t("DashboardEarn.core.invalidAmount");
}

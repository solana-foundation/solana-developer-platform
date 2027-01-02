import { decimalScale } from "@sdp/solana/amount";
import { operationAmountSchema } from "@sdp/types/operations";
import { z } from "zod";
import type { AppLocale } from "@/i18n/config";
import type { useTranslations } from "@/i18n/provider";
import { formatNumber } from "@/lib/number-format";
import { readTypedNumber, type TypedNumber, writeTypedNumber } from "@/lib/typed-number";
import { isPositiveDecimal } from "./earn-decimal";

/**
 * Normalize the amount before both the request and its retry key are built.
 *
 * @param locale - The viewer's locale, which says how the text reads.
 * @returns The schema of a typed amount: any text in, an exact decimal string above zero out.
 */
export function earnAmountSchema(locale: AppLocale) {
  return z
    .string()
    .transform((text, context) => {
      const typed = readTypedNumber(text, locale);
      if (typed.kind === "number") return typed.value;
      context.addIssue({ code: "custom", message: typed.kind });
      return z.NEVER;
    })
    .pipe(operationAmountSchema.shape.value)
    .refine(isPositiveDecimal);
}

/**
 * Why a typed amount can't go through. Excess digits are said at once and kept visible for
 * correction, including on paste; the rest waits for Review.
 *
 * @param typed - What the field's text reads as.
 * @param error - The schema's refusal, once Review has asked for the amount.
 * @param decimals - How many decimals the token takes, where known.
 * @param locale - The viewer's locale.
 * @param t - Translator.
 * @returns The line under the field, or undefined while nothing is wrong.
 */
export function earnAmountError(
  typed: TypedNumber,
  error: string | undefined,
  decimals: number | undefined,
  locale: AppLocale,
  t: ReturnType<typeof useTranslations>
): string | undefined {
  if (decimals !== undefined && typed.kind === "number" && decimalScale(typed.value) > decimals)
    return t("DashboardEarn.deposit.vaultAmountPrecision", { decimals });
  if (error === undefined) return undefined;
  switch (typed.kind) {
    case "empty":
      return t("DashboardEarn.core.positiveAmount");
    case "ambiguous":
      return t("DashboardEarn.core.ambiguousAmount", {
        thousands: typed.thousands,
        decimals: writeTypedNumber(typed.decimals, locale),
      });
    case "unreadable":
      return t("DashboardEarn.core.unreadableAmount", { example: formatNumber(locale, 1000.5, 2) });
    case "number":
      return typed.value === "0"
        ? t("DashboardEarn.core.invalidAmount")
        : t("DashboardEarn.core.amountOutOfRange");
    default: {
      const unhandled: never = typed;
      throw new Error(`Unknown typed amount: ${JSON.stringify(unhandled)}`);
    }
  }
}

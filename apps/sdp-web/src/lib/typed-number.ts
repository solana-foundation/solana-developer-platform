import { normalizeDecimalString } from "@sdp/types/idempotency";
import type { AppLocale } from "@/i18n/config";
import { formatNumber } from "@/lib/number-format";

/*
 * Numbers as people type and paste them, read digit by digit and never through a float.
 *
 * English writes thousands with a comma and decimals with a point, and reads one way. Our other
 * languages write a decimal comma, yet keypads, wallets and explorers still give their viewers a
 * point, and some regions turn the marks round (Mexico writes 1,000 where Spain writes 1.000). So
 * there, one mark before exactly three digits could be thousands or decimals, and is never guessed.
 */

/** What a typed number says. */
export type TypedNumber =
  | { readonly kind: "empty" }
  /** An exact decimal string, in its canonical spelling. */
  | { readonly kind: "number"; readonly value: string }
  /** One mark before exactly three digits, with both numbers it could be. */
  | { readonly kind: "ambiguous"; readonly thousands: string; readonly decimals: string }
  | { readonly kind: "unreadable" };

// The whole part, plain or set apart in threes by one mark, then the decimals. A number set apart
// never starts with a zero, so "0.125" is only ever a decimal.
const DECIMAL_POINT = /^(\d*|[1-9]\d{0,2}([, ])\d{3}(?:\2\d{3})*)(?:\.(\d*))?$/;
const DECIMAL_COMMA = /^(\d*|[1-9]\d{0,2}([. ])\d{3}(?:\2\d{3})*)(?:,(\d*))?$/;
const LONE_MARK = /^([1-9]\d{0,2})[.,](\d{3})$/;

/** The mark a language writes decimals with. */
function decimalMark(locale: AppLocale): string {
  return formatNumber(locale, 0, 1).replace(/\d/g, "");
}

function readAs(writing: RegExp, text: string): string | undefined {
  const match = writing.exec(text);
  if (match === null || !/\d/.test(text)) return undefined;
  const [, whole = "", , fraction = ""] = match;
  return normalizeDecimalString(`${whole.replace(/\D/g, "")}.${fraction}`);
}

/**
 * Reads a typed or pasted number the way the viewer's language writes it.
 *
 * @param typed - The field's text.
 * @param locale - The viewer's locale.
 * @returns The number as an exact decimal string, or why the text is no single number.
 *
 * @example
 * ```ts
 * readTypedNumber("1,000.50", "en"); // { kind: "number", value: "1000.5" }
 * readTypedNumber("1.000,50", "es"); // { kind: "number", value: "1000.5" }
 * readTypedNumber("1.000", "es"); // { kind: "ambiguous", thousands: "1000", decimals: "1" }
 * ```
 */
export function readTypedNumber(typed: string, locale: AppLocale): TypedNumber {
  // Any space sets thousands apart; French writes a narrow, non-breaking one.
  const text = typed.trim().replace(/\s/g, " ");
  if (text === "") return { kind: "empty" };
  const point = readAs(DECIMAL_POINT, text);
  if (decimalMark(locale) === ".") {
    return point === undefined ? { kind: "unreadable" } : { kind: "number", value: point };
  }
  const lone = LONE_MARK.exec(text);
  if (lone !== null) {
    const [, whole = "", rest = ""] = lone;
    const decimals = normalizeDecimalString(`${whole}.${rest}`);
    return { kind: "ambiguous", thousands: `${whole}${rest}`, decimals };
  }
  const value = readAs(DECIMAL_COMMA, text) ?? point;
  return value === undefined ? { kind: "unreadable" } : { kind: "number", value };
}

/**
 * Writes a decimal string into a field as the viewer's language does, so that it reads back as the
 * same number: nothing between thousands, and a fourth decimal where three could be thousands.
 *
 * @param value - An unsigned decimal string.
 * @param locale - The viewer's locale.
 * @returns The field's text.
 */
export function writeTypedNumber(value: string, locale: AppLocale): string {
  const text = value.replace(".", decimalMark(locale));
  return readTypedNumber(text, locale).kind === "ambiguous" ? `${text}0` : text;
}

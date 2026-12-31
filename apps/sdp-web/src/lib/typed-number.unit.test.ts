import { describe, expect, it } from "vitest";
import { supportedLocales } from "@/i18n/config";
import { formatNumber } from "@/lib/number-format";
import { readTypedNumber, writeTypedNumber } from "@/lib/typed-number";

/** The languages that write a decimal comma. */
const commaLocales = ["es", "fr", "pt", "vi"] as const;

describe("readTypedNumber", () => {
  it.each(supportedLocales)("reads digits and a decimal point exactly in %s", (locale) => {
    const read = Object.fromEntries(
      [
        "1000",
        " 007 ",
        "\u00a01000.50\u202f",
        ".5",
        "5.",
        "0.125",
        // More digits than a float holds.
        "12345678901234567890.123456789012345678",
      ].map((text) => [text, readTypedNumber(text, locale)])
    );
    expect(read).toEqual({
      "1000": { kind: "number", value: "1000" },
      " 007 ": { kind: "number", value: "7" },
      "\u00a01000.50\u202f": { kind: "number", value: "1000.5" },
      ".5": { kind: "number", value: "0.5" },
      "5.": { kind: "number", value: "5" },
      "0.125": { kind: "number", value: "0.125" },
      "12345678901234567890.123456789012345678": {
        kind: "number",
        value: "12345678901234567890.123456789012345678",
      },
    });
    expect(readTypedNumber(" \u00a0", locale)).toEqual({ kind: "empty" });
  });

  it.each(supportedLocales)("reads back what the app writes to the cent in %s", (locale) => {
    for (const amount of [0.5, 12.25, 1000.5, 60250.87, 1234567.89]) {
      expect(readTypedNumber(formatNumber(locale, amount, 2), locale)).toEqual({
        kind: "number",
        value: String(amount),
      });
    }
  });

  it.each([
    ["1,000", "1000"],
    ["125,000.00", "125000"],
    ["1,234,567.891", "1234567.891"],
    ["1 000.5", "1000.5"],
    ["1.000", "1"],
    ["1.234", "1.234"],
  ])("reads %s one way in English", (text, value) => {
    expect(readTypedNumber(text, "en")).toEqual({ kind: "number", value });
  });

  it.each(
    commaLocales.flatMap((locale) =>
      [
        ["1000,50", "1000.5"],
        ["1.000,50", "1000.5"],
        ["1 000,50", "1000.5"],
        ["1\u00a0000,50", "1000.5"],
        ["1\u202f000,50", "1000.5"],
        ["1.234.567", "1234567"],
        // As Mexico, wallets and explorers write it.
        ["1,234.56", "1234.56"],
        ["1000.50", "1000.5"],
        // Three decimals, where the digits before them can't be thousands.
        ["0,125", "0.125"],
        ["1234,567", "1234.567"],
        ["1,2340", "1.234"],
      ].map(([text, value]) => [locale, text, value] as const)
    )
  )("reads in %s: %s as %s", (locale, text, value) => {
    expect(readTypedNumber(text ?? "", locale)).toEqual({ kind: "number", value });
  });

  it.each(
    commaLocales.flatMap((locale) =>
      [
        ["1.000", "1000", "1"],
        ["1,000", "1000", "1"],
        ["12.345", "12345", "12.345"],
        ["999,900", "999900", "999.9"],
      ].map(([text, thousands, decimals]) => [locale, text, thousands, decimals] as const)
    )
  )("never picks for a %s viewer: %s could be %s or %s", (locale, text, thousands, decimals) => {
    expect(readTypedNumber(text ?? "", locale)).toEqual({ kind: "ambiguous", thousands, decimals });
  });

  it.each(supportedLocales)("reads nothing that isn't one number in %s", (locale) => {
    for (const text of [
      "1e2",
      "-5",
      "$5",
      "5%",
      "abc",
      ".",
      ",",
      "1  000",
      "12,34,567",
      "1.00,5",
    ]) {
      expect([text, readTypedNumber(text, locale)]).toEqual([text, { kind: "unreadable" }]);
    }
  });

  it.each(["1000,50", "1,00", "0,500", "1.000,50", "1.000.000", "1,000 000"])(
    "never takes a comma for a decimal in English: %s",
    (text) => {
      expect(readTypedNumber(text, "en")).toEqual({ kind: "unreadable" });
    }
  );

  it("never reads one text as two numbers in two languages", () => {
    let texts = [""];
    let readable = 0;
    for (let length = 1; length <= 7; length += 1) {
      texts = texts.flatMap((text) => ["0", "1", ".", ",", " "].map((mark) => `${text}${mark}`));
      for (const text of texts) {
        const values = supportedLocales
          .map((locale) => readTypedNumber(text, locale))
          .flatMap((typed) => (typed.kind === "number" ? [typed.value] : []));
        readable += values.length;
        if (new Set(values).size > 1) throw new Error(`"${text}" reads as ${values.join(" and ")}`);
      }
    }
    expect(readable).toBeGreaterThan(1000);
  });
});

describe("writeTypedNumber", () => {
  it("writes the decimal mark of the viewer's language", () => {
    expect(writeTypedNumber("1234.5", "en")).toBe("1234.5");
    expect(supportedLocales.map((locale) => writeTypedNumber("1234.567891", locale))).toEqual([
      "1234.567891",
      "1234,567891",
      "1234,567891",
      "1234,567891",
      "1234,567891",
    ]);
    // Three decimals alone could be thousands.
    expect(writeTypedNumber("12.345", "en")).toBe("12.345");
    expect(writeTypedNumber("12.345", "es")).toBe("12,3450");
  });

  it.each(supportedLocales)("writes what reads back as the same number in %s", (locale) => {
    for (const value of ["0", "125000", "0.125", "1.001", "12.345", "999.999", "1000.001"]) {
      expect(readTypedNumber(writeTypedNumber(value, locale), locale)).toEqual({
        kind: "number",
        value,
      });
    }
  });
});

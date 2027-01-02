import { describe, expect, it } from "vitest";
import { formatCompactDollars, formatDollars, formatNumber, formatPercent } from "./number-format";

describe("number format", () => {
  it("groups and fixes the decimals in the reader's locale", () => {
    expect(formatNumber("en", 24800, 2)).toBe("24,800.00");
    expect(formatNumber("en", 100_218_750.4)).toBe("100,218,750");
    expect(formatNumber("de", 96.4, 2)).toBe("96,40");
  });

  it("writes dollars as the reader's locale does, the sign after the amount where it goes there", () => {
    expect(formatDollars("en", 2_750_000)).toBe("$2,750,000");
    expect(formatDollars("en", 4.5, 2)).toBe("$4.50");
    expect(formatDollars("es", 2_750_000)).toBe("2.750.000\u00a0$");
  });

  it("shortens dollars with the locale's own word for a million, and drops the zeros", () => {
    expect(formatCompactDollars("en", 2_750_000)).toBe("$2.75M");
    expect(formatCompactDollars("en", 250_000)).toBe("$250K");
    expect(formatCompactDollars("pt", 2_750_000)).toBe("$\u00a02,75\u00a0mi");
  });

  it("reads a rate given in percent", () => {
    expect(formatPercent("en", 4.5, 1)).toBe("4.5%");
  });
});

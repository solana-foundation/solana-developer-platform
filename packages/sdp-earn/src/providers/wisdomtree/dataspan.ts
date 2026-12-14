import {
  compareDecimalAmounts,
  decimalStringFromNumber,
  multiplyDecimalAmounts,
} from "@sdp/payments/decimal";
import { SdpPaymentsError } from "@sdp/payments/errors";
import { z } from "zod";
import { providerUnavailable } from "#/errors";
import { providerFetch } from "#/fetch";

const NAV_URL = "https://dataspanapi.wisdomtree.com/funddetails/nav/";
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
// NAV is struck on market days. A calendar week covers weekends and closures.
const MAX_NAV_AGE_MS = 7 * DAY_MS;
const AUM_SCALES = ["1000", "1000000"] as const;
const MAX_AUM_USD = decimalStringFromNumber(Number.MAX_SAFE_INTEGER);
// Allow up to one basis point for rounding in the issuer's published NAV.
const AUM_LOWER_FACTOR = "0.9999";
const AUM_UPPER_FACTOR = "1.0001";

const boundedAmount = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const fundNavSchema = z.object({
  ticker: z.string(),
  dt: z.iso.date(),
  nav: boundedAmount.positive(),
  sharesOutstanding: boundedAmount,
  aum: boundedAmount,
});

/** Use dated issuer NAV to reconcile the reported fund AUM to USD. */
export async function readWisdomTreeFundAumUsd(apiKey: string, ticker: string): Promise<number> {
  const url = new URL(NAV_URL);
  url.searchParams.set("ticker", ticker);
  const { response, parsed } = await providerFetch("wisdomtree", url.toString(), {
    method: "GET",
    headers: { "x-wt-dataspan-key": apiKey },
    redirect: "error",
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (!response.ok) {
    throw providerUnavailable("WisdomTree DataSpan NAV request failed", {
      provider: "wisdomtree",
      providerStatus: response.status,
    });
  }

  const result = fundNavSchema.safeParse(parsed);
  if (!result.success || result.data.ticker !== ticker) {
    throw providerUnavailable("WisdomTree DataSpan returned invalid NAV for the requested fund");
  }
  const { dt, nav, sharesOutstanding, aum } = result.data;
  const marketDate = Date.parse(dt);
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  if (marketDate > today || today - marketDate > MAX_NAV_AGE_MS) {
    throw providerUnavailable("WisdomTree DataSpan NAV date is outside the accepted window");
  }

  // The issuer's guide describes millions, but the live WTGXX feed reports
  // thousands. Compare the issuer's AUM with its same-date NAV and shares to
  // identify the scale. Persist the scaled AUM, never the comparison value.
  if (aum === 0 && sharesOutstanding === 0) return 0;
  try {
    const impliedAum = multiplyDecimalAmounts(
      decimalStringFromNumber(nav),
      decimalStringFromNumber(sharesOutstanding)
    );
    const minimum = multiplyDecimalAmounts(impliedAum, AUM_LOWER_FACTOR);
    const maximum = multiplyDecimalAmounts(impliedAum, AUM_UPPER_FACTOR);
    const reportedAum = decimalStringFromNumber(aum);
    // The positive scales are 1,000x apart, so at most one fits the tolerance.
    for (const scale of AUM_SCALES) {
      const candidate = multiplyDecimalAmounts(reportedAum, scale);
      if (
        compareDecimalAmounts(candidate, "0") > 0 &&
        compareDecimalAmounts(candidate, MAX_AUM_USD) <= 0 &&
        compareDecimalAmounts(candidate, minimum) >= 0 &&
        compareDecimalAmounts(candidate, maximum) <= 0
      ) {
        return Number(candidate);
      }
    }
  } catch (error) {
    if (!(error instanceof SdpPaymentsError) || error.code !== "BAD_REQUEST") throw error;
    throw providerUnavailable("WisdomTree DataSpan AUM exceeds the supported decimal range");
  }
  throw providerUnavailable("WisdomTree DataSpan AUM units do not reconcile to issuer NAV");
}

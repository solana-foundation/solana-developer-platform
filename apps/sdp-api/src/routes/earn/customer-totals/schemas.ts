import { utcDaySchema } from "@sdp/types/timestamps";
import { z } from "zod";

/** UTC reporting days. Each side is optional, so neither one means all time. */
export const customerTotalsQuerySchema = z
  .strictObject({
    from: utcDaySchema
      .describe("First UTC day to count, as YYYY-MM-DD. Omit it to count from the first activity.")
      .optional(),
    to: utcDaySchema
      .describe("Last UTC day to count, as YYYY-MM-DD, included in full. Omit it to count to now.")
      .optional(),
  })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    path: ["to"],
    message: "to is before from",
  });

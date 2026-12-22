import { z } from "zod";

const utcDay = z.iso
  .date()
  .refine((day) => day >= "0001-01-01", "Date must be within years 0001 to 9999.");

/** UTC reporting days. Each side is optional, so neither one means all time. */
export const customerTotalsQuerySchema = z
  .strictObject({
    from: utcDay
      .describe("First UTC day to count, as YYYY-MM-DD. Omit it to count from the first activity.")
      .optional(),
    to: utcDay
      .describe("Last UTC day to count, as YYYY-MM-DD, included in full. Omit it to count to now.")
      .optional(),
  })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    path: ["to"],
    message: "to is before from",
  });

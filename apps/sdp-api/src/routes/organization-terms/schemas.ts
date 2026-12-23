import { z } from "zod";

/** The Terms of Use version the admin read and accepted for the organization. */
export const acceptTermsSchema = z.strictObject({
  termsVersion: z.string().min(1).max(64),
  acceptTerms: z.literal(true),
});

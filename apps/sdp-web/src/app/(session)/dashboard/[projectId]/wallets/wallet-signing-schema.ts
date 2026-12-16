import { PRIVY_OWNER_ID_PATTERN } from "@sdp/types/custody";
import { z } from "zod";

export const walletSigningSchema = z.discriminatedUnion("signingMode", [
  z.strictObject({ signingMode: z.literal("automated"), privyOwnerId: z.literal("").optional() }),
  z.strictObject({
    signingMode: z.literal("approval_required"),
    privyOwnerId: z.string().regex(PRIVY_OWNER_ID_PATTERN),
  }),
]);

export function readWalletSigning(form: FormData, required: boolean) {
  const fields = Object.fromEntries(
    ["signingMode", "privyOwnerId"]
      .filter((name) => form.has(name))
      .map((name) => [name, form.get(name)])
  );
  return required ? walletSigningSchema.safeParse(fields) : z.strictObject({}).safeParse(fields);
}

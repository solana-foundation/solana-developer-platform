import { customerReferenceSchema } from "@sdp/types/earn-core";
import { isAddress } from "@solana/addresses";
import { z } from "zod";

export const updateCustomerReferenceSchema = z.strictObject({
  ownerAddress: z
    .string()
    .max(44)
    .refine((address): boolean => isAddress(address)),
  reference: customerReferenceSchema,
});

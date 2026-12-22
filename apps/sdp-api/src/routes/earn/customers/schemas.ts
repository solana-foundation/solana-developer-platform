import { EARN_CUSTOMER_VIEWS } from "@sdp/types/earn-core";
import { z } from "zod";
import { withOpenApi } from "@/openapi/schemas/base";
import { EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
import { earnWalletPositionsQuerySchema, solanaAddressFilterSchema } from "@/routes/earn/schemas";

export const earnCustomersQuerySchema = z
  .strictObject({
    view: z
      .enum(EARN_CUSTOMER_VIEWS)
      .default("active")
      .describe(
        "active lists wallets with an open holding or a pending deposit or withdrawal, closed lists wallets whose positions have all closed, and all lists both."
      ),
    provider: z
      .string()
      .min(1)
      .max(128)
      .describe(
        "With providerReference, only wallets with an open holding in this strategy or a record of it: a pending one under active, any under closed and all."
      )
      .optional(),
    providerReference: solanaAddressFilterSchema
      .describe("The strategy's vault address. Requires provider.")
      .optional(),
    search: z
      .string()
      .min(1)
      .max(128)
      .describe(
        "Only wallets whose owner address or customer reference contains this text, ignoring case. Can't be combined with ownerAddress."
      )
      .optional(),
    ownerAddress: withOpenApi(
      earnWalletPositionsQuerySchema.shape.ownerAddress
        .describe("Only this wallet. Can't be combined with search.")
        .optional(),
      { param: { example: EARN_OWNER_ADDRESS_EXAMPLE } }
    ),
    page: z.coerce.number().int().min(1).default(1).describe("Page number, from 1."),
    pageSize: z.coerce.number().int().min(1).max(100).default(25).describe("Wallets per page."),
  })
  .superRefine((query, ctx) => {
    if ((query.provider === undefined) !== (query.providerReference === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: [query.provider === undefined ? "provider" : "providerReference"],
        message: "Use provider and providerReference together",
      });
    }
    if (query.search !== undefined && query.ownerAddress !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["search"],
        message: "Choose search or ownerAddress",
      });
    }
  });

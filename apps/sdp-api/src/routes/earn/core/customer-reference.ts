import { getDb } from "@/db/client";
import {
  claimCustomerReference,
  hasEarnCustomer,
} from "@/db/repositories/earn-customer-routes.repository";
import { conflict, forbidden, notFound } from "@/lib/errors";
import { success } from "@/lib/response";
import { type AuthorizeInput, getAuthorized } from "@/middleware/authorize";
import type { AppContext } from "@/routes/earn/context";
import { AuditService } from "@/services/audit.service";
import { earnOperationActor } from "./prepare";
import { updateCustomerReferenceSchema } from "./schemas";

export async function authorizeReference(c: AppContext, request: AuthorizeInput) {
  const actor = earnOperationActor(c);
  if (actor.auth.authType !== "clerk") throw forbidden("Dashboard session required");
  const input = updateCustomerReferenceSchema.parse(request.body);
  if (!(await hasEarnCustomer(getDb(c.env), actor, input.ownerAddress)))
    throw notFound("Earn customer");
  return { actor, input };
}

export async function updateCustomerReference(c: AppContext) {
  const { actor, input } = getAuthorized<Awaited<ReturnType<typeof authorizeReference>>>(c);
  await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const saved = await claimCustomerReference(tx, actor, input);
    if (!saved) throw conflict("This wallet already has a customer reference.");
    return {
      entry: {
        action: "create",
        resourceType: "earn_customer_reference",
        resourceId: input.ownerAddress,
        metadata: { projectId: actor.projectId, environment: actor.environment },
      },
      result: input.reference,
    };
  });
  return success(c, { reference: input.reference });
}

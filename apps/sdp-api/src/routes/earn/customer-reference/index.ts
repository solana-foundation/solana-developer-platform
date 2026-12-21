import { Hono } from "hono";
import { getDb } from "@/db/client";
import {
  claimCustomerReference,
  hasEarnCustomer,
} from "@/db/repositories/earn-customer-references.repository";
import { conflict, forbidden, notFound } from "@/lib/errors";
import { success } from "@/lib/response";
import { type AuthorizeInput, authorize, getAuthorized } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { requireAction } from "@/middleware/require-action";
import { validateBody } from "@/middleware/validate";
import type { AppContext } from "@/routes/earn/context";
import { earnOperationActor } from "@/routes/earn/core/prepare";
import { AuditService } from "@/services/audit.service";
import type { Env } from "@/types/env";
import { updateCustomerReferenceSchema } from "./schemas";

async function authorizeReference(c: AppContext, request: AuthorizeInput) {
  const actor = earnOperationActor(c);
  if (actor.auth.authType !== "clerk") throw forbidden("Dashboard session required");
  const input = updateCustomerReferenceSchema.parse(request.body);
  if (!(await hasEarnCustomer(getDb(c.env), actor, input.ownerAddress)))
    throw notFound("Earn customer");
  return { actor, input };
}

async function updateCustomerReference(c: AppContext) {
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

export const customerReferenceRoutes = new Hono<{ Bindings: Env }>();
customerReferenceRoutes.put(
  "/",
  requireAction("earn.manage"),
  validateBody(updateCustomerReferenceSchema),
  authorize(authorizeReference),
  idempotent({ key: "accepted", serverErrors: "store" }),
  updateCustomerReference
);

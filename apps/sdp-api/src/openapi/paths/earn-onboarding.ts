import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { EARN_ONBOARDING_STATES } from "@sdp/types/earn-onboarding";
import { z } from "zod";
import { errorResponseSchema, successResponseSchema } from "@/openapi/schemas/base";
import {
  onboardingApplicationSchema,
  onboardingCorrectionBodySchema,
  onboardingCorrectionParamsSchema,
  onboardingFormParamsSchema,
  onboardingParamsSchema,
  onboardingUploadSchema,
  onboardingWalletSchema,
} from "@/routes/earn-onboarding/schemas";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";

/** Internal only. Earn publication and the Earn shelf remain separately gated. */
export function registerEarnOnboardingPaths(registry: OpenAPIRegistry) {
  const status = z.object({
    counterpartyId: z.string(),
    state: z.enum(EARN_ONBOARDING_STATES),
    reconciliationRequired: z.boolean().optional(),
    providerStatus: z.string().optional(),
    organizationGuid: z.uuid().nullable().optional(),
    personGuid: z.uuid().nullable().optional(),
    corrections: z.array(z.record(z.string(), z.unknown())).optional(),
    correctionDueAt: z.string().nullable().optional(),
  });
  const security: Array<Record<string, string[]>> = [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }];
  type Params =
    | typeof onboardingParamsSchema
    | typeof onboardingFormParamsSchema
    | typeof onboardingCorrectionParamsSchema;
  function route(
    method: "get" | "post",
    path: string,
    operationId: string,
    summary: string,
    description: string,
    params: Params,
    response: z.ZodType,
    body?: z.ZodType
  ) {
    const request: NonNullable<Parameters<OpenAPIRegistry["registerPath"]>[0]["request"]> = {
      params,
    };
    if (method === "post") {
      request.headers = declaredIdempotencyHeaders({ key: "required", serverErrors: "store" });
    }
    if (body !== undefined) request.body = { required: true, content: jsonContent(body) };
    const code = path.endsWith("/documents") ? 201 : 200;
    const responses: NonNullable<Parameters<OpenAPIRegistry["registerPath"]>[0]["responses"]> = {
      200: {
        description: "Onboarding result",
        content: jsonContent(successResponseSchema(response)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 413, 429, 500, 503]),
    };
    // Document storage creates a reference; every other route returns 200.
    if (code === 201) {
      responses[201] = {
        description: "Document stored",
        content: jsonContent(successResponseSchema(response)),
      };
    }
    registry.registerPath({
      method,
      path: `/v1/earn/onboarding/wisdomtree/${path}`,
      operationId,
      summary,
      tags: ["Earn"],
      [DOCS_GROUP]: EARN_GROUPS.onboarding,
      security,
      description,
      request,
      responses,
    });
  }
  route(
    "get",
    "forms/{entityType}",
    "getEarnWisdomTreeOnboardingForm",
    "Get a WisdomTree verification form",
    "Returns the current KYC or KYB form for the applicant's entity type. Use its field rules and the applicant's own answers.",
    onboardingFormParamsSchema,
    z.object({ form: z.record(z.string(), z.unknown()) })
  );
  route(
    "get",
    "{counterpartyId}",
    "getEarnWisdomTreeOnboarding",
    "Get verification status",
    "Returns the counterparty's verification status, requested corrections and deadline. Check this after a timeout before submitting another application.",
    onboardingParamsSchema,
    status
  );
  route(
    "post",
    "{counterpartyId}",
    "saveEarnWisdomTreeOnboarding",
    "Save a verification application",
    "Creates a KYC application or saves or submits the existing KYB application. Submission starts review. After a timeout, reconcile the application before creating another.",
    onboardingParamsSchema,
    status,
    onboardingApplicationSchema
  );
  route(
    "post",
    "{counterpartyId}/documents",
    "uploadEarnWisdomTreeOnboardingDocument",
    "Upload a verification document",
    "Uploads a document to the provider and returns a document ID. SDP stores only an encrypted reference. Send a base64-encoded PDF, JPEG or PNG up to 20 MiB after decoding.",
    onboardingParamsSchema,
    z.object({ documentId: z.string() }),
    onboardingUploadSchema
  );
  route(
    "post",
    "{counterpartyId}/corrections/{reasonId}",
    "answerEarnWisdomTreeOnboardingCorrection",
    "Answer a verification request",
    "Answers one correction on a KYB application. Submit the same application again when all corrections are complete.",
    onboardingCorrectionParamsSchema,
    z.object({ counterpartyId: z.string(), reasonId: z.number(), answered: z.boolean() }),
    onboardingCorrectionBodySchema
  );
  route(
    "post",
    "{counterpartyId}/wallets",
    "registerEarnWisdomTreeCustomerWallet",
    "Register a customer wallet",
    "Registers a Solana wallet for an active child organization. Prove control with a base58 Ed25519 signature over the registration message or an authorized custody wallet binding in the same project.",
    onboardingParamsSchema,
    z.object({ counterpartyId: z.string(), owner: z.string(), registered: z.boolean() }),
    onboardingWalletSchema
  );
}

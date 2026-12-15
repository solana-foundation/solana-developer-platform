import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

import {
  assetProfileIdParamSchema,
  listAssetProfilesQuerySchema,
  updateAssetProfileRequestSchema,
} from "@/openapi/schemas/asset-profiles";
import { errorResponseSchema, tokenIdParamSchema } from "@/openapi/schemas/base";
import { createTokenWithAssetProfileRequestSchema } from "@/openapi/schemas/issuance";
import { errorResponses, jsonContent } from "./helpers";
import {
  assetProfileFieldOptionsResponse,
  assetProfileResponse,
  listAssetProfilesResponse,
  tokenWithAssetProfileResponse,
} from "./responses";

export function registerAssetProfilePaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/issuance/asset-profiles/field-options",
    tags: ["Asset Profiles"],
    summary: "Get asset profile field options",
    operationId: "getAssetProfileFieldOptions",
    description: "Lists supported asset categories and the types available in each.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Asset profile field options",
        content: jsonContent(assetProfileFieldOptionsResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/asset-profiles",
    tags: ["Asset Profiles"],
    summary: "List asset profiles",
    operationId: "listAssetProfiles",
    description: "Lists asset profiles for the authenticated organization and project.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: listAssetProfilesQuerySchema,
    },
    responses: {
      200: {
        description: "Asset profiles list",
        content: jsonContent(listAssetProfilesResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/create-with-asset-profile",
    tags: ["Asset Profiles"],
    summary: "Create token with asset profile",
    operationId: "createTokenWithAssetProfile",
    description:
      "Creates a token and its asset profile together. If either fails, neither is saved. Requires Asset Profiles.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(createTokenWithAssetProfileRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Token and asset profile created",
        content: jsonContent(tokenWithAssetProfileResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/asset-profiles/by-token/{tokenId}",
    tags: ["Asset Profiles"],
    summary: "Get asset profile by token",
    operationId: "getAssetProfileByToken",
    description: "Returns the active profile for a token, if one exists.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Asset profile",
        content: jsonContent(assetProfileResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/asset-profiles/{profileId}",
    tags: ["Asset Profiles"],
    summary: "Get asset profile",
    operationId: "getAssetProfile",
    description: "Returns an asset profile by ID.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        profileId: assetProfileIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Asset profile",
        content: jsonContent(assetProfileResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/issuance/asset-profiles/{profileId}",
    tags: ["Asset Profiles"],
    summary: "Update asset profile",
    operationId: "updateAssetProfile",
    description:
      "Updates one or more fields on an asset profile. The category and type must be compatible. Changing the type or metadata regenerates public metadata using `issuanceMetadata.visibility.public`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        profileId: assetProfileIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(updateAssetProfileRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Asset profile updated",
        content: jsonContent(assetProfileResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/issuance/asset-profiles/{profileId}",
    tags: ["Asset Profiles"],
    summary: "Archive asset profile",
    operationId: "archiveAssetProfile",
    description: "Archives an asset profile and hides it from default lists.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        profileId: assetProfileIdParamSchema,
      }),
    },
    responses: {
      204: {
        description: "Asset profile archived",
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });
}

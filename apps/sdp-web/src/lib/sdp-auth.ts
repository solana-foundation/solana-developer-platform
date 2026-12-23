import { auth } from "@clerk/nextjs/server";
import { cache } from "react";
import { SIGN_IN_PATH } from "@/lib/clerk-config";

/**
 * Clerk's auth state for the current request, resolved once per request.
 * @returns the request's Clerk auth object
 */
export const getSdpAuth = cache(async () => auth());

export const requireSignedIn = cache(async () =>
  auth.protect({ unauthenticatedUrl: SIGN_IN_PATH })
);

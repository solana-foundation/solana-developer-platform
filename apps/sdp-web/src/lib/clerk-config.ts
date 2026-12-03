import { DEFAULT_SDP_WEB_URL } from "@sdp/types/site";

export const SIGN_IN_PATH = "/sign-in";

export function signInHref(returnTo: string): string {
  return `${SIGN_IN_PATH}?${new URLSearchParams({ redirect_url: returnTo })}`;
}

export const SIGN_UP_PATH = "/sign-up";

/** Direct entry for sandbox users creating a separate mainnet account. */
export const MAINNET_SIGN_UP_URL = `${DEFAULT_SDP_WEB_URL}${SIGN_UP_PATH}`;

// Clerk always allows a redirect back to the page's own origin. Left empty or unset, it also allows
// every subdomain of the Clerk domain's parent, so the list stays non-empty to keep redirects on SDP.
export const SIGN_IN_REDIRECT_ORIGINS = ["https://platform.solana.com"];

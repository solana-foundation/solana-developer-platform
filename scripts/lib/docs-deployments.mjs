import {
  DEFAULT_SDP_SANDBOX_WEB_URL,
  DEFAULT_SDP_WEB_URL,
} from "../../packages/sdp-types/src/site.ts";

// Public origins where clients reach the docs through the web proxy.
export const deployments = {
  stage: "https://app-preview.solana.com",
  devnet: DEFAULT_SDP_SANDBOX_WEB_URL,
  production: DEFAULT_SDP_WEB_URL,
};

export function docsOrigin(deployment) {
  if (!Object.hasOwn(deployments, deployment)) {
    throw new Error(`Expected one of ${Object.keys(deployments).join(", ")}`);
  }
  return deployments[deployment];
}

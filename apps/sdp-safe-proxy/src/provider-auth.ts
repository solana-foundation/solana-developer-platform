import { createHash, randomUUID } from "node:crypto";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { SignJWT } from "jose";

export interface FireblocksCredential {
  apiKey: string;
  privateKey: CryptoKey;
}

export interface PrivyCredential {
  appId: string;
  appSecret: string;
}

export type ProviderCredential =
  | { provider: "fireblocks"; fireblocks: FireblocksCredential }
  | { provider: "privy"; privy: PrivyCredential };

export interface PlatformKey {
  secretId: string;
  version: number;
}

export interface PlatformCredential<Credential extends ProviderCredential = ProviderCredential> {
  credential: Credential;
  key: PlatformKey | null;
}

export type PlatformCredentials = {
  [Provider in SafeProxyProvider]: PlatformCredential<
    Extract<ProviderCredential, { provider: Provider }>
  > | null;
};

type FireblocksAuthHeaders = { Authorization: string; "X-API-Key": string };
type PrivyAuthHeaders = { Authorization: string; "privy-app-id": string };

const FIREBLOCKS_TOKEN_LIFETIME_SECONDS = 30;

export async function authHeaders(
  credential: ProviderCredential,
  target: string,
  body: string
): Promise<FireblocksAuthHeaders | PrivyAuthHeaders> {
  switch (credential.provider) {
    case "fireblocks": {
      const { apiKey, privateKey } = credential.fireblocks;
      const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({ bodyHash, nonce: randomUUID(), uri: target })
        .setProtectedHeader({ alg: "RS256" })
        .setSubject(apiKey)
        .setIssuedAt(now)
        .setExpirationTime(now + FIREBLOCKS_TOKEN_LIFETIME_SECONDS)
        .sign(privateKey);
      return { Authorization: `Bearer ${token}`, "X-API-Key": apiKey };
    }
    case "privy": {
      const { appId, appSecret } = credential.privy;
      const basic = Buffer.from(`${appId}:${appSecret}`, "utf8").toString("base64");
      return { Authorization: `Basic ${basic}`, "privy-app-id": appId };
    }
    default: {
      const unreachable: never = credential;
      return unreachable;
    }
  }
}

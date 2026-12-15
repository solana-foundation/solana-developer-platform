import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const DEFAULT_CLERK_TEST_ORG_NAME = "Solana";
const DEFAULT_CLERK_TEST_EMAIL = "e2e-smoke+sdp-web@example.com";
const BASE_URL = "http://localhost:3100";
// Deployed dashboards the external GCP smoke may target instead of a local `next start`.
// Each deployment's Clerk production instance (stage's is the SDP Stage application on
// app-preview.solana.com) scopes its client cookie to its own domain, so the page under
// test must live there; a localhost or vercel.app page can never complete the sign-in.
const GCP_DEPLOYED_WEB_URLS = ["https://app-preview.solana.com"];
const GCP_DEV_API_URL = "https://sdp-api-dev.solana.com";
export const GCP_EXTERNAL_API_URLS = [
  GCP_DEV_API_URL,
  "https://sdp-api-preview.solana.com",
  // Keep the stage aliases available while the deployed dashboard migrates.
  "https://api-stage.solana.com",
  "https://api-preview.solana.com",
];
// A deployed dashboard sits behind Vercel Bot Protection; a Vercel Firewall custom
// rule lets requests carrying this token through (playwright/support/vercel-bypass.ts).
const vercelBypassTokenSchema = z
  .string({ error: "SDP_CANARY_BYPASS_TOKEN is required against a deployed dashboard" })
  .trim()
  .min(1, "SDP_CANARY_BYPASS_TOKEN is required against a deployed dashboard");

type E2EEnvCommon = {
  baseURL: string;
  clerkSecretKey: string;
  clerkPublishableKey: string;
  clerkOrgName: string;
  clerkTestEmail: string;
  sdpApiBaseUrl: string;
  ticketAuth: boolean;
  /** True when the run targets a deployed dashboard and must not start a local web server. */
  deployedWeb: boolean;
  /** Vercel Bot Protection bypass token, set only when the run targets a deployed dashboard. */
  vercelBypassToken: string | null;
  webServerEnv: Record<string, string>;
};

type E2EEnv = E2EEnvCommon &
  (
    | {
        clerkOrgId: string;
        expectedProjectId: string;
        useExternalApi: true;
      }
    | {
        clerkOrgId: string | null;
        expectedProjectId: null;
        useExternalApi: false;
      }
  );

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const content = fs.readFileSync(filePath, "utf8");
  const entries: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    let value = line.slice(separatorIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    entries[key] = value;
  }

  return entries;
}

function getFallbackEnv(): Record<string, string> {
  const repoRoot = path.resolve(__dirname, "..");
  const local = parseEnvFile(path.join(repoRoot, ".env.local"));
  const preview = parseEnvFile(path.join(repoRoot, ".env.preview"));

  return {
    ...local,
    ...preview,
  };
}

function resolveEnvValue(
  name: string,
  fallback: Record<string, string>,
  defaultValue?: string
): string {
  const value = process.env[name] ?? fallback[name] ?? defaultValue;
  if (!value) {
    throw new Error(
      `Missing required E2E environment variable: ${name}. Run the command under \`doppler run\`, or provide the value via process env. apps/sdp-web/.env.local remains available only as a local fallback.`
    );
  }
  return value;
}

function resolveOptionalEnvValue(name: string, fallback: Record<string, string>): string | null {
  const value = process.env[name] ?? fallback[name];
  return value?.trim() ? value : null;
}

function resolveExplicitEnvValue(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`External GCP smoke requires an explicit ${name}`);
  }
  return value;
}

let cachedEnv: E2EEnv | null = null;

export function getE2EEnv(): E2EEnv {
  if (cachedEnv) {
    return cachedEnv;
  }

  const fallback = getFallbackEnv();
  const useExternalApi = process.env.PLAYWRIGHT_USE_EXTERNAL_API === "1";
  const deployedWebUrl = process.env.PLAYWRIGHT_BASE_URL?.trim().replace(/\/$/, "") || null;
  if (useExternalApi && deployedWebUrl && !GCP_DEPLOYED_WEB_URLS.includes(deployedWebUrl)) {
    throw new Error(
      `External GCP smoke only accepts ${GCP_DEPLOYED_WEB_URLS.join(", ")} as PLAYWRIGHT_BASE_URL; received ${deployedWebUrl}`
    );
  }
  const deployedWeb = useExternalApi && deployedWebUrl !== null;
  if (useExternalApi && !deployedWeb && process.env.PLAYWRIGHT_USE_NEXT_START !== "1") {
    throw new Error(
      "External GCP smoke requires PLAYWRIGHT_USE_NEXT_START=1 or a deployed PLAYWRIGHT_BASE_URL"
    );
  }
  const vercelBypassToken = deployedWeb
    ? vercelBypassTokenSchema.parse(process.env.SDP_CANARY_BYPASS_TOKEN)
    : null;
  if (useExternalApi && process.env.NODE_ENV !== "production") {
    throw new Error("External GCP smoke requires NODE_ENV=production");
  }
  const explicitExternalApiUrl = useExternalApi
    ? resolveExplicitEnvValue("PLAYWRIGHT_API_URL").replace(/\/$/, "")
    : null;
  if (explicitExternalApiUrl && !GCP_EXTERNAL_API_URLS.includes(explicitExternalApiUrl)) {
    throw new Error(
      `External GCP smoke only accepts ${GCP_EXTERNAL_API_URLS.join(", ")}; received ${explicitExternalApiUrl}`
    );
  }

  const clerkSecretKey = resolveEnvValue("CLERK_SECRET_KEY", fallback);
  const clerkPublishableKey = resolveEnvValue("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", fallback);
  // Explicit opt-in to the production-Clerk sign-in-token flow (stage smoke).
  // Not inferred from the key prefix: a misconfigured key must fail loudly, not
  // silently fall back to the @clerk/testing path and pass without exercising it.
  const ticketAuth = process.env.E2E_CLERK_TICKET_AUTH === "1";
  if (ticketAuth && !clerkPublishableKey.startsWith("pk_live_")) {
    throw new Error(
      "E2E_CLERK_TICKET_AUTH=1 requires a production (pk_live_) Clerk publishable key"
    );
  }
  const sdpApiBaseUrl =
    explicitExternalApiUrl ??
    resolveEnvValue(
      "SDP_API_BASE_URL",
      {
        ...fallback,
        SDP_API_BASE_URL:
          fallback.SDP_API_BASE_URL ||
          fallback.NEXT_PUBLIC_SDP_API_BASE_URL ||
          fallback.NEXT_PUBLIC_API_BASE_URL,
      },
      GCP_DEV_API_URL
    );
  const publicApiBaseUrl =
    process.env.NEXT_PUBLIC_SDP_API_BASE_URL ??
    fallback.NEXT_PUBLIC_SDP_API_BASE_URL ??
    sdpApiBaseUrl;
  const identityEnv = useExternalApi
    ? {
        clerkOrgId: resolveExplicitEnvValue("E2E_CLERK_ORG_ID"),
        clerkTestEmail: resolveExplicitEnvValue("E2E_CLERK_TEST_EMAIL"),
        expectedProjectId: resolveExplicitEnvValue("E2E_SDP_PROJECT_ID"),
        useExternalApi: true as const,
      }
    : {
        clerkOrgId: resolveOptionalEnvValue("E2E_CLERK_ORG_ID", fallback),
        clerkTestEmail: resolveEnvValue("E2E_CLERK_TEST_EMAIL", fallback, DEFAULT_CLERK_TEST_EMAIL),
        expectedProjectId: null,
        useExternalApi: false as const,
      };
  cachedEnv = {
    baseURL: deployedWebUrl ?? BASE_URL,
    clerkSecretKey,
    clerkPublishableKey,
    clerkOrgName: resolveEnvValue("E2E_CLERK_ORG_NAME", fallback, DEFAULT_CLERK_TEST_ORG_NAME),
    ...identityEnv,
    sdpApiBaseUrl,
    ticketAuth,
    deployedWeb,
    vercelBypassToken,
    webServerEnv: {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerkPublishableKey,
      CLERK_SECRET_KEY: clerkSecretKey,
      SDP_API_BASE_URL: sdpApiBaseUrl,
      NEXT_PUBLIC_SDP_API_BASE_URL: publicApiBaseUrl,
      NEXT_PUBLIC_DISABLE_SENTRY: "1",
      NEXT_PUBLIC_SENTRY_DSN: "",
      NODE_ENV: process.env.NODE_ENV ?? "development",
    },
  };

  return cachedEnv;
}

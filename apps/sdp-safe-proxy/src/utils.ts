import {
  isCustodyProviderInReleaseChannel,
  resolveSdpReleaseChannel,
} from "@sdp/types/release-channels";
import { z } from "zod";
import type { SafeProxyProvider } from "./endpoints/providers";

export const positiveInteger = z.coerce.number().int().positive();

export function readEnv<Settings extends z.ZodRawShape>(
  settings: Settings
): z.infer<z.ZodObject<Settings>> {
  const parsed = z.object(settings).safeParse(process.env);
  if (parsed.success) return parsed.data;
  const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
  throw new Error(`invalid settings: ${names.join(", ")}`);
}

export function providerTarget(url: string, provider: string, cluster: string): string | null {
  const { pathname, search } = new URL(url);
  const prefix = `/${provider}/${cluster}`;
  if (!pathname.startsWith(`${prefix}/`)) return null;
  return pathname.slice(prefix.length) + search;
}

export function inReleaseChannel(provider: SafeProxyProvider): boolean {
  return isCustodyProviderInReleaseChannel(
    resolveSdpReleaseChannel(process.env.SDP_RELEASE_CHANNEL),
    provider,
    "managed"
  );
}

// Cloud Run kills an instance whose startup probe has not passed after about 70s
// (10s delay + 6 x 10s). Five attempts of up to 5s each (jose's fetch timeout)
// plus these delays end within about 40s.
export const STARTUP_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export async function withRetries<T>(
  task: () => Promise<T>,
  options: {
    delaysMs: readonly number[];
    onRetry: (error: Error, attempt: number) => void;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (const [attempt, delayMs] of options.delaysMs.entries()) {
    try {
      return await task();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause), { cause });
      options.onRetry(error, attempt + 1);
      await sleep(delayMs);
    }
  }
  return task();
}

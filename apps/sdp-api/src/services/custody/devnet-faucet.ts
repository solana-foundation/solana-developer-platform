import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  WALLET_FAUCET_ASSETS,
  WALLET_FAUCET_FAILURE_REASONS,
  WALLET_STABLECOIN_FAUCET_ISSUERS,
  type WalletFaucetAssetsResponse,
  type WalletFaucetStatus,
  type WalletSolFaucetResponse,
  type WalletStablecoinFaucetAsset,
  type WalletStablecoinFaucetResponse,
} from "@sdp/types/custody";
import {
  type Address,
  commitmentComparator,
  type GetSignatureStatusesApi,
  isSolanaError,
  type RequestAirdropApi,
  type Rpc,
  type Signature,
  sol,
  solToLamports,
} from "@solana/kit";
import { z } from "zod";
import {
  AppError,
  forbidden,
  providerNotConfigured,
  rateLimited,
  serviceUnavailable,
  solanaRpcError,
} from "@/lib/errors";
import { fetchProviderJson } from "@/lib/provider-json";
import { getProcessEnv } from "@/lib/runtime-env";
import { getLogger } from "@/runtime/logger";

const DEVNET_FAUCET_LAMPORTS = solToLamports(sol("1"));

const FAUCET_CONFIRMATION_TIMEOUT_MS = 15_000;
const FAUCET_CONFIRMATION_POLL_MS = 1_000;

/**
 * Airdrops the devnet faucet amount to `walletAddress` and waits, bounded, for it to confirm, so
 * a caller that reads the balance next sees the funds. RPC: one `requestAirdrop` and one
 * `getSignatureStatuses` per poll interval that ends inside the window, 14 at most.
 *
 * @throws AppError FORBIDDEN (`faucet_devnet_only`) when the open cluster scope is not devnet.
 * @throws AppError SOLANA_RPC_ERROR when every provider refused the airdrop.
 */
export async function requestDevnetFaucetAirdrop(
  walletAddress: Address
): Promise<WalletSolFaucetResponse> {
  assertDevnetScope();

  // SAFETY: the scope's cluster is devnet (checked above), whose nodes serve requestAirdrop. Kit
  // types the pooled client as the union of every cluster's client, mainnet's without the method.
  const rpc = createClusterRpc() as Rpc<GetSignatureStatusesApi & RequestAirdropApi>;
  let signature: Signature;
  try {
    signature = await rpc.requestAirdrop(walletAddress, DEVNET_FAUCET_LAMPORTS).send();
  } catch (error) {
    if (!isSolanaError(error)) throw error;
    getLogger().warn(
      { event: "wallet_faucet_airdrop_refused", solana_error_code: error.context.__code },
      "Devnet faucet refused the airdrop"
    );
    throw solanaRpcError("The devnet faucet refused the airdrop.");
  }

  return {
    asset: "sol",
    signature,
    status: await waitForAirdropConfirmation(rpc, signature),
    lamports: DEVNET_FAUCET_LAMPORTS.toString(),
  };
}

/**
 * The assets SDP requests itself on this deployment: SOL and Paxos's always, Circle's only with
 * Circle's key, read here as where Circle is called. The dashboard links the rest to their sites.
 *
 * @returns The requestable assets, in `WALLET_FAUCET_ASSETS` order.
 */
export function readRequestableFaucetAssets(): WalletFaucetAssetsResponse {
  const hasCircleKey = Boolean(getProcessEnv().CIRCLE_FAUCET_API_KEY?.trim());
  return {
    requestable: WALLET_FAUCET_ASSETS.filter((asset) => {
      if (asset === "sol") return true;
      const issuer = WALLET_STABLECOIN_FAUCET_ISSUERS[asset];
      switch (issuer.name) {
        case "paxos":
          return true;
        case "circle":
          return hasCircleKey;
        default: {
          const unreachable: never = issuer;
          return unreachable;
        }
      }
    }),
  };
}

/** Circle's testnet faucet API: one drip per asset, address and network every 2 hours. */
const CIRCLE_FAUCET_URL = "https://api.circle.com/v1/faucet/drips";
/**
 * Paxos's testnet faucet: the unauthenticated endpoint faucet.paxos.com itself calls. Paxos
 * documents the faucet as permissionless but not this endpoint, so a change on their side
 * shows up as SERVICE_UNAVAILABLE here.
 */
const PAXOS_FAUCET_URL = "https://api.sandbox.paxos.com/v2/treasury/faucet/transfers";
const ISSUER_FAUCET_TIMEOUT_MS = 10_000;
/** An issuer's answer is read for the log only; anything longer is refused unread. */
const ISSUER_FAUCET_MAX_BODY_BYTES = 4_096;

/**
 * Asks the stablecoin's issuer faucet to send devnet `asset` to `walletAddress`: Circle for USDC
 * and EURC, Paxos for PYUSD and USDG. The issuer signs and sends the transfer itself and names
 * no transaction SDP could wait on. No RPC calls; one HTTPS request to the issuer.
 *
 * @throws AppError FORBIDDEN (`faucet_devnet_only`) when the open cluster scope is not devnet.
 * @throws AppError PROVIDER_NOT_CONFIGURED when Circle's faucet is not open to this deployment:
 *   no key, or a key Circle refuses (its faucet API needs a mainnet-upgraded account).
 * @throws AppError RATE_LIMITED when the issuer answers 429.
 * @throws AppError SERVICE_UNAVAILABLE when the issuer cannot be reached or refuses otherwise,
 *   including a timeout, after which the issuer may still send the drip.
 */
export async function requestDevnetStablecoinDrip(
  walletAddress: Address,
  asset: WalletStablecoinFaucetAsset
): Promise<WalletStablecoinFaucetResponse> {
  assertDevnetScope();
  const issuer = WALLET_STABLECOIN_FAUCET_ISSUERS[asset];
  switch (issuer.name) {
    case "paxos":
      await postIssuerFaucet("paxos", asset, PAXOS_FAUCET_URL, {
        headers: {},
        body: { token: issuer.token, network: "SOLANA", address: walletAddress },
      });
      break;
    case "circle": {
      // Only USDC and EURC need Circle's key, so it is read here, where Circle is called.
      const key = getProcessEnv().CIRCLE_FAUCET_API_KEY?.trim();
      if (!key) throw circleFaucetUnavailable();
      await postIssuerFaucet("circle", asset, CIRCLE_FAUCET_URL, {
        headers: { Authorization: `Bearer ${key}` },
        body: {
          address: walletAddress,
          blockchain: "SOL-DEVNET",
          usdc: issuer.token === "USDC",
          eurc: issuer.token === "EURC",
        },
      });
      break;
    }
    default: {
      const unreachable: never = issuer;
      throw unreachable;
    }
  }
  return { asset, status: "requested" };
}

function circleFaucetUnavailable(): AppError {
  return providerNotConfigured("Circle's faucet API is not available on this deployment.", {
    reason: WALLET_FAUCET_FAILURE_REASONS.notSent,
  });
}

/**
 * One POST to an issuer's faucet; a 2xx (Circle's is an empty 204) is acceptance. The shared
 * provider client logs the issuer's own wording; its status decides the caller's message.
 * Neither issuer documents an error code for its per-wallet limit, so only a 429 reads as one.
 */
async function postIssuerFaucet(
  issuer: "circle" | "paxos",
  asset: WalletStablecoinFaucetAsset,
  url: string,
  request: { headers: Record<string, string>; body: Record<string, unknown> }
): Promise<void> {
  try {
    await fetchProviderJson(issuer, url, z.unknown(), {
      method: "POST",
      headers: { ...request.headers, "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
      timeoutMs: ISSUER_FAUCET_TIMEOUT_MS,
      maxBytes: ISSUER_FAUCET_MAX_BODY_BYTES,
      acceptEmptyBody: true,
    });
  } catch (error) {
    throw issuerFaucetRefusal(issuer, asset, error);
  }
}

/** The HTTP status the provider client records when the issuer answered at all. */
const providerStatusSchema = z.number().int();

/**
 * Maps the provider client's PROVIDER_UNAVAILABLE onto what the faucet's caller can act on. Only
 * an issuer's 4xx is a refusal: no answer, an unreadable 2xx or a 5xx (which may come after the
 * drip went out) leaves the drip's fate unknown.
 */
function issuerFaucetRefusal(
  issuer: "circle" | "paxos",
  asset: WalletStablecoinFaucetAsset,
  error: unknown
): AppError {
  const details = error instanceof AppError ? error.details : undefined;
  const status = providerStatusSchema.safeParse(details?.providerStatus).data;
  const refusal = mapIssuerStatus(issuer, status);
  getLogger().warn(
    {
      event: "wallet_faucet_issuer_outcome",
      issuer,
      asset,
      http_status: status,
      provider_reason: details?.reason,
      reason: refusal.details?.reason,
    },
    "Issuer faucet drip did not succeed"
  );
  return refusal;
}

function mapIssuerStatus(issuer: "circle" | "paxos", status: number | undefined): AppError {
  if (status === undefined || status < 400 || status >= 500) {
    return serviceUnavailable(
      "The token's faucet did not answer. The tokens may still arrive, so check the balance before trying again.",
      { reason: WALLET_FAUCET_FAILURE_REASONS.outcomeUnknown }
    );
  }
  if (issuer === "circle" && (status === 401 || status === 403)) {
    return circleFaucetUnavailable();
  }
  if (status === 429) {
    return rateLimited(
      "The token's faucet has sent this wallet its limit for now. Try again later.",
      { reason: WALLET_FAUCET_FAILURE_REASONS.notSent }
    );
  }
  return serviceUnavailable("The token's faucet refused the request.", {
    reason: WALLET_FAUCET_FAILURE_REASONS.notSent,
  });
}

/**
 * @throws AppError FORBIDDEN (`faucet_devnet_only`) when the open cluster scope is not devnet.
 */
export function assertDevnetScope(): void {
  const { cluster } = currentClusterScope();
  if (cluster !== "devnet") {
    throw forbidden("The faucet funds devnet wallets only", {
      reason: "faucet_devnet_only",
      cluster,
    });
  }
}

/**
 * Polls the airdrop's status once per interval until it is confirmed or failed, or the window
 * closes. A failed read is not the airdrop's outcome, so the poll goes on within the window.
 */
async function waitForAirdropConfirmation(
  rpc: Rpc<GetSignatureStatusesApi>,
  signature: Signature
): Promise<WalletFaucetStatus> {
  const deadline = Date.now() + FAUCET_CONFIRMATION_TIMEOUT_MS;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, FAUCET_CONFIRMATION_POLL_MS));
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const abortSignal = AbortSignal.timeout(remainingMs);
    try {
      const {
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send({ abortSignal });
      if (status?.err) return "failed";
      if (
        status?.confirmationStatus &&
        commitmentComparator(status.confirmationStatus, "confirmed") >= 0
      ) {
        return "confirmed";
      }
    } catch (error) {
      if (abortSignal.aborted) break;
      getLogger().warn(
        {
          event: "wallet_faucet_confirmation_check_failed",
          error: error instanceof Error ? error.name : typeof error,
        },
        "Devnet faucet confirmation check failed"
      );
    }
  }
  return "timeout";
}

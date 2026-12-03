import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import type {
  WalletFaucetStatus,
  WalletSolFaucetResponse,
  WalletStablecoinFaucetResponse,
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
import {
  forbidden,
  providerNotConfigured,
  rateLimited,
  serviceUnavailable,
  solanaRpcError,
} from "@/lib/errors";
import { getLogger } from "@/runtime/logger";

const DEVNET_FAUCET_LAMPORTS = solToLamports(sol("1"));

const FAUCET_CONFIRMATION_TIMEOUT_MS = 15_000;
const FAUCET_CONFIRMATION_POLL_MS = 1_000;

/**
 * Airdrops the devnet faucet amount to `walletAddress` and waits, bounded, for it to confirm, so
 * a caller that reads the balance next sees the funds. RPC: one `requestAirdrop` and one
 * `getSignatureStatuses` per poll interval that ends inside the window, 14 at most.
 *
 * @param walletAddress - The custody wallet to fund.
 * @returns The airdrop's signature, where it stood when the wait ended, and its amount.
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
    throw solanaRpcError("The devnet faucet refused the airdrop. Try again later.");
  }

  return {
    asset: "sol",
    signature,
    status: await waitForAirdropConfirmation(rpc, signature),
    lamports: DEVNET_FAUCET_LAMPORTS.toString(),
  };
}

/** Circle's testnet faucet API: one drip per asset, address and network every 2 hours. */
const CIRCLE_FAUCET_URL = "https://api.circle.com/v1/faucet/drips";
const CIRCLE_FAUCET_TIMEOUT_MS = 10_000;

/**
 * Asks Circle's testnet faucet to send devnet `asset` to `walletAddress`. Circle signs and sends
 * the transfer itself and answers 204 with no transaction, so nothing here waits on chain. No
 * RPC calls; one HTTPS request to Circle.
 *
 * @param walletAddress - The custody wallet to fund.
 * @param asset - The Circle-issued stablecoin to request.
 * @param apiKey - `CIRCLE_FAUCET_API_KEY`; unset or blank refuses the drip.
 * @returns That Circle accepted the drip.
 * @throws AppError FORBIDDEN (`faucet_devnet_only`) when the open cluster scope is not devnet.
 * @throws AppError PROVIDER_NOT_CONFIGURED when no Circle faucet key is configured.
 * @throws AppError RATE_LIMITED when Circle refuses because the wallet's window is not over.
 * @throws AppError SERVICE_UNAVAILABLE when Circle cannot be reached or refuses otherwise.
 */
export async function requestDevnetStablecoinDrip(
  walletAddress: Address,
  asset: WalletStablecoinFaucetResponse["asset"],
  apiKey: string | undefined
): Promise<WalletStablecoinFaucetResponse> {
  assertDevnetScope();
  const key = apiKey?.trim();
  if (!key) {
    throw providerNotConfigured("Test stablecoins are not available on this deployment.");
  }

  let response: Response;
  try {
    response = await fetch(CIRCLE_FAUCET_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        address: walletAddress,
        blockchain: "SOL-DEVNET",
        usdc: asset === "usdc",
        eurc: asset === "eurc",
      }),
      signal: AbortSignal.timeout(CIRCLE_FAUCET_TIMEOUT_MS),
    });
  } catch (error) {
    getLogger().warn(
      {
        event: "wallet_faucet_circle_unreachable",
        asset,
        error: error instanceof Error ? error.name : typeof error,
      },
      "Circle faucet request failed"
    );
    throw serviceUnavailable("Circle's faucet did not answer. Try again later.");
  }

  if (response.ok) return { asset, status: "requested" };

  // Circle's wording is not ours to show; its status decides the message, and the log keeps it.
  const body = await response.text().catch(() => "");
  getLogger().warn(
    {
      event: "wallet_faucet_circle_refused",
      asset,
      http_status: response.status,
      circle_message: body.slice(0, 200),
    },
    "Circle faucet refused the drip"
  );
  if (response.status === 429 || /limit/i.test(body)) {
    throw rateLimited(
      "Circle's faucet sends each token to a wallet once every 2 hours. Try again later."
    );
  }
  throw serviceUnavailable("Circle's faucet refused the request. Try again later.");
}

function assertDevnetScope(): void {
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
 *
 * @param rpc - The scope's cluster client.
 * @param signature - The airdrop transaction.
 * @returns Where the airdrop stood when the wait ended.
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

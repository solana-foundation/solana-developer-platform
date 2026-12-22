import { apiTestSupport } from "@sdp/api/test-support";
import {
  confirmTransaction,
  createRpc,
  getRecentBlockhash,
  sendTransaction,
} from "@sdp/rpc/solana";
import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { RUN_INTEGRATION_TESTS } from "#/helpers/integration";
import { DEVNET_KORA_TOKENS, requireKoraEndpoint } from "#/helpers/kora";
import { env } from "#env-impl";

const { DVP_SWAP_PROGRAM_PROGRAM_ADDRESS, KoraAdapter, KoraClient } = apiTestSupport;

const koraSurfpoolShim = (env as { KORA_SURFPOOL_SHIM?: string }).KORA_SURFPOOL_SHIM;
const MEMO_PROGRAM_ADDRESS = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;

describe.skipIf(koraSurfpoolShim !== "true" || !RUN_INTEGRATION_TESTS)("Kora Surfpool shim", () => {
  it("serves the devnet mint policy in fee-payment order", async () => {
    const { rpcUrl } = requireKoraEndpoint();
    const client = new KoraClient({ rpcUrl });
    const { tokens } = await client.getSupportedTokens();
    expect(tokens).toEqual(DEVNET_KORA_TOKENS);
  });

  it("fee-payer signs, through the regular Kora adapter, a transaction the cluster confirms", async () => {
    const { rpcUrl } = requireKoraEndpoint();
    const adapter = new KoraAdapter({
      rpcUrl,
      userId: "sdp:v1:system:integration-kora-surfpool-shim",
    });
    const config = await new KoraClient({ rpcUrl }).getConfig();
    expect(config.validation_config.allowed_programs).toContain(DVP_SWAP_PROGRAM_PROGRAM_ADDRESS);
    const solanaRpcUrl = env.SOLANA_RPC_URL;
    if (!solanaRpcUrl) {
      throw new Error("SOLANA_RPC_URL is not configured for integration tests.");
    }
    const rpc = createRpc(solanaRpcUrl);
    const feePayer = await adapter.getFeePayer();
    const { blockhash, lastValidBlockHeight } = await getRecentBlockhash(rpc, "confirmed");
    const instruction = {
      programAddress: MEMO_PROGRAM_ADDRESS,
      accounts: [],
      data: new TextEncoder().encode(`kora surfpool shim ${Date.now()}`),
    };
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions([instruction], m)
    );
    const transactionBytes = new Uint8Array(
      getTransactionEncoder().encode(compileTransaction(message))
    );

    const signature = await sendTransaction(rpc, await adapter.signAsFeePayer(transactionBytes));
    const confirmation = await confirmTransaction(rpc, signature, { commitment: "confirmed" });

    expect(confirmation.err).toBeNull();
  });
});

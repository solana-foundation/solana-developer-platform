import type { Address } from "@solana/kit";
import { parseAnswer, type Signed } from "#/outcome";
import type { CustodyProviderDefinition, Send } from "#/provider";
import {
  encodeLocalBytes,
  LOCAL_SIGN_PATH,
  LOCAL_WALLET_PATH,
  localSignAnswerSchema,
  localWalletAnswerSchema,
} from "./api";

/** A wallet whose key the deployment holds itself. It has one wallet, so the wallet id is unused. */
export const localProvider = {
  id: "local",
  walletIdPrefix: null,
  getWallet: readLocalWallet,
  // The project's one local wallet is the deployment key's address, so a second create in the
  // project names the same wallet and is refused when it is recorded.
  async createWallet(send): Promise<{ walletId: string; address: Address }> {
    const { address } = await readLocalWallet(send);
    return { walletId: address, address };
  },
  async sign(send, { transaction }): Promise<Signed> {
    const answer = parseAnswer(
      localSignAnswerSchema,
      await send({
        method: "POST",
        path: LOCAL_SIGN_PATH,
        body: { message: encodeLocalBytes(transaction.messageBytes) },
      })
    );
    return { phase: "signed", signature: answer.signature, providerStatus: "signed" };
  },
} as const satisfies CustodyProviderDefinition;

async function readLocalWallet(send: Send): Promise<{ address: Address }> {
  return parseAnswer(
    localWalletAnswerSchema,
    await send({ method: "GET", path: LOCAL_WALLET_PATH })
  );
}

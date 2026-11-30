import { type Address, address } from "@solana/kit";
import { parseAnswer, type Signed } from "#/outcome";
import type { CustodyProviderDefinition } from "#/provider";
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
  async getWallet(send): Promise<{ address: Address }> {
    const answer = parseAnswer(
      localWalletAnswerSchema,
      await send({ method: "GET", path: LOCAL_WALLET_PATH })
    );
    return { address: address(answer.address) };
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
    return { status: "signed", signature: answer.signature, providerStatus: "signed" };
  },
} as const satisfies CustodyProviderDefinition;

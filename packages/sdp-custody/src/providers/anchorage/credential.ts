import { z } from "zod";
import { ProviderCallError, parseAnswer } from "#/outcome";
import { type AnchorageWallet, readAnchorageWallet } from "./api";
import { type AnchorageCredential, createAnchorageSender } from "./sender";

/** Signed read validates both API access and signing key; no withdrawal or signature is proposed. */
export async function checkAnchorageCredential(
  credential: AnchorageCredential & { walletId: string }
): Promise<
  { status: "success"; wallet: AnchorageWallet } | { status: "failed" | "retry_unknown" }
> {
  const signal = AbortSignal.timeout(10_000);
  try {
    const sender = createAnchorageSender(credential);
    const send = (request: Parameters<typeof sender>[0]) => sender(request, signal);
    parseAnswer(
      z.object({ data: z.object({ id: z.string().min(1), permissions: z.array(z.unknown()) }) }),
      await send({ method: "GET", path: "/v2/apikey" })
    );
    const wallet = await readAnchorageWallet(send, credential.walletId);
    return { status: "success" as const, wallet };
  } catch (error) {
    if (
      error instanceof ProviderCallError &&
      ["credential", "rejected", "conflict"].includes(error.kind)
    )
      return { status: "failed" as const };
    return { status: "retry_unknown" as const };
  }
}

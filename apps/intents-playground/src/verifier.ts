// Verifies a plan's transaction in the browser with `@sdp/intents-verifier`. It reads the surfnet
// through the dev server's `/rpc`, so the service that planned the transaction takes no part.

import { type VerifiedTransaction, Verifier } from "@sdp/intents-verifier";

import { knownIntents, type Plan } from "@/api";
import { fromBase64 } from "@/encoding";
import { SURFNET_RPC } from "@/rpc";

/// What the verifier compares: the message that the service says the transaction proves, and the
/// plan's whole intents, which a private intent's message and a flow's part render from.
type Planned = Pick<Plan, "message" | "intents" | "flowIntent">;

export interface Verified extends VerifiedTransaction {
  /// Whether the transaction proves the message that the plan shows.
  matches: boolean;
}

let loading: Promise<Verifier> | null = null;

/// The module loads on the first verify, so a page with no built module still runs.
function verifier(): Promise<Verifier> {
  loading ??= import("@sdp/intents-verifier/verifier.wasm?url")
    .then((module) => Verifier.load(module.default))
    .catch((error: unknown) => {
      loading = null;
      throw new Error(
        `The verifier module does not load. Build it with \`pnpm --filter @sdp/intents-verifier build:wasm\`.\n\n${error}`
      );
    });

  return loading;
}

/// The bytes that `owner` signs for a private bunker, built in the module.
export async function ownerMessages(owner: string, text?: string) {
  return (await verifier()).ownerMessages(owner, text);
}

/// The bunker and the vault of `owner`, as the bunker program derives them.
export async function bunkerAddresses(owner: string) {
  return (await verifier()).bunker(owner);
}

export async function verifyPlan(plan: Planned, transaction: NonNullable<Plan["transaction"]>) {
  const message = fromBase64(transaction.messageBytes);
  const intents = knownIntents(plan).map(fromBase64);
  const verified = await (await verifier()).verifyMessage(message, SURFNET_RPC, intents);

  return { ...verified, matches: verified.message === plan.message } satisfies Verified;
}

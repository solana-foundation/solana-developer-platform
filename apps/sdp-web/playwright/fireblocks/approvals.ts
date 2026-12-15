import { createHash, createPublicKey, type KeyObject, randomUUID, sign } from "node:crypto";
import { parseTokenAmount } from "@sdp/solana/amount";
import { SOL_DECIMALS } from "@sdp/types/well-known-tokens";
import { z } from "zod";

export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const approvalItem = z.object({
  requestPayload: z.string().max(65_536),
  userStatus: z.string(),
  quorumStatus: z
    .object({
      requestStatus: z.string(),
      quorum: z.object({
        type: z.string(),
        threshold: z.number().int().positive(),
        currentApprovalCount: z.number().int().nonnegative(),
      }),
    })
    .nullish(),
});
const approvalPayload = z.object({
  requestId: identifier,
  requestType: identifier,
  expiresAt: z.number().int().positive(),
  requestData: z.record(z.string(), z.unknown()),
});
const approvalPage = z.object({
  data: z.array(approvalItem).max(30),
  next: z.string().max(2048).nullish(),
});
const workspace = z.object({ id: identifier });
const approvalKeys = z.object({
  data: z.array(
    z.object({
      id: identifier,
      userId: identifier,
      status: z.string(),
      approvalApiPublicKey: z.object({ algorithm: z.string(), publicKeyPem: z.string() }),
    })
  ),
});

const transactionSchema = z.object({
  id: identifier,
  externalTxId: identifier,
  createdBy: identifier,
  operation: z.literal("TRANSFER"),
  assetId: z.string(),
  source: z.object({ type: z.literal("VAULT_ACCOUNT"), id: identifier }),
  destinationAddress: z.string().nullish(),
  destination: z
    .object({
      oneTimeAddress: z.object({ address: z.string() }).nullish(),
    })
    .nullish(),
  amountInfo: z.object({ amount: z.string().optional(), requestedAmount: z.string().optional() }),
  status: z.string(),
  subStatus: z.string().nullish(),
  txHash: z.string().nullish(),
});

type Actor = {
  userId: string;
  apiKey: KeyObject;
  approvalKeyId: string;
  approvalKey: KeyObject;
};

export const payloadBindingSchema = z.object({
  requestType: identifier,
  transactionIdPath: z.array(identifier).min(1).max(8),
  destinationPath: z.array(identifier).min(1).max(8).optional(),
});

type TransferIntent = {
  externalTxId: string;
  initiatorId: string;
  vaultId: string;
  destination: string;
  assetId: string;
  amount: string;
};

type Approval = { item: z.infer<typeof approvalItem>; payload: z.infer<typeof approvalPayload> };
type Vote = "approve" | "reject";
const pendingUser = "USER_NOT_APPROVED";
const approvedUser = "USER_APPROVED";

export const solAmount = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,9})(\.\d{1,9})?$/,
    "Expected a SOL decimal with at most nine fractional digits"
  );

export function solLamports(amount: string): bigint {
  return parseTokenAmount(solAmount.parse(amount), SOL_DECIMALS);
}

function readPath(root: unknown, path: readonly string[]): unknown {
  let value = root;
  for (const key of path) {
    const object = z.record(z.string(), z.unknown()).safeParse(value);
    if (!object.success || !Object.hasOwn(object.data, key)) return undefined;
    value = object.data[key];
  }
  return value;
}

// The public SDK documents the signed container, but not transaction-specific
// requestData fields. Use the mapping confirmed for this workspace and fail closed.
export class FireblocksApprovalController {
  constructor(
    private readonly origin: "https://api.fireblocks.io" | "https://sandbox-api.fireblocks.io",
    private readonly workspaceId: string,
    private readonly binding: z.infer<typeof payloadBindingSchema>,
    private readonly actors: ReadonlyMap<string, Actor>,
    private readonly fetcher: typeof fetch = fetch
  ) {
    const distinct = new Set(Array.from(actors.values(), ({ userId }) => userId));
    if (actors.size < 2 || distinct.size !== actors.size)
      throw new Error("Use distinct Fireblocks API users for the approval controller");
    for (const actor of actors.values()) {
      if (
        actor.apiKey.asymmetricKeyType !== "rsa" ||
        actor.approvalKey.asymmetricKeyType !== "ed25519"
      )
        throw new Error("Use an RSA authentication key and an Ed25519 approval key for each voter");
    }
  }

  private async request(
    actorName: string,
    uri: string,
    vote?: { decision: Vote; approval: Approval }
  ) {
    const actor = this.actors.get(actorName);
    if (!actor) throw new Error("Unknown Fireblocks QA voter");
    const body =
      vote?.decision === "approve"
        ? JSON.stringify({
            signature: sign(
              null,
              Buffer.from(vote.approval.item.requestPayload),
              actor.approvalKey
            ).toString("base64url"),
            keyId: actor.approvalKeyId,
          })
        : "";
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: actor.userId,
      uri,
      iat: now,
      exp: now + 30,
      nonce: randomUUID(),
      bodyHash: createHash("sha256").update(body).digest("hex"),
    };
    const jwt = [JSON.stringify({ alg: "RS256", typ: "JWT" }), JSON.stringify(claims)]
      .map((part) => Buffer.from(part).toString("base64url"))
      .join(".");
    const signature = sign("RSA-SHA256", Buffer.from(jwt), actor.apiKey).toString("base64url");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}.${signature}`,
      "X-API-Key": actor.userId,
    };
    if (body) headers["Content-Type"] = "application/json";
    if (vote) {
      headers["Idempotency-Key"] = createHash("sha256")
        .update(JSON.stringify([this.workspaceId, actor.userId, uri]))
        .digest("hex")
        .slice(0, 40);
    }
    let response: Response;
    try {
      response = await this.fetcher(`${this.origin}${uri}`, {
        method: vote ? "POST" : "GET",
        headers,
        body: body || undefined,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(
        "Fireblocks did not answer. Inspect the original transaction and vote before continuing."
      );
    }
    if (!response.ok)
      throw new Error(
        `Fireblocks QA request returned HTTP ${response.status} for ${uri.split("?")[0]}`
      );
    return response;
  }

  async verifyWorkspace(actor: string) {
    const result = workspace.parse(await (await this.request(actor, "/v1/workspace")).json());
    if (result.id !== this.workspaceId)
      throw new Error("Fireblocks API user is in the wrong workspace");
  }

  async verifyApprovers(initiatorId: string) {
    if (Array.from(this.actors.values()).some(({ userId }) => userId === initiatorId))
      throw new Error("The SDP Editor must be separate from all QA approvers");
    await Promise.all(
      Array.from(this.actors, async ([name, actor]) => {
        await this.verifyWorkspace(name);
        const query = new URLSearchParams({ pageSize: "30" });
        const [queue, keys] = await Promise.all([
          this.request(name, `/v1/approvals?${query}`),
          this.request(
            name,
            `/v1/management/api_users/${encodeURIComponent(actor.userId)}/approval_keys`
          ),
        ]);
        approvalPage.parse(await queue.json());
        const key = approvalKeys
          .parse(await keys.json())
          .data.find(({ id }) => id === actor.approvalKeyId);
        if (
          !key ||
          key.userId !== actor.userId ||
          key.status !== "APPROVAL_API_KEY_STATUS_ENABLED" ||
          key.approvalApiPublicKey.algorithm !== "EDDSA_ED25519" ||
          !createPublicKey(key.approvalApiPublicKey.publicKeyPem).equals(
            createPublicKey(actor.approvalKey)
          )
        ) {
          throw new Error(
            `Voter ${name} needs its own enabled Ed25519 approval key matching the local private key`
          );
        }
      })
    );
  }

  async transaction(actor: string, intent: TransferIntent) {
    const uri = `/v1/transactions/external_tx_id/${encodeURIComponent(intent.externalTxId)}`;
    const tx = transactionSchema.parse(await (await this.request(actor, uri)).json());
    const address = tx.destinationAddress || tx.destination?.oneTimeAddress?.address;
    const amount = tx.amountInfo.requestedAmount ?? tx.amountInfo.amount;
    if (
      tx.externalTxId !== intent.externalTxId ||
      tx.createdBy !== intent.initiatorId ||
      tx.assetId !== intent.assetId ||
      tx.source.id !== intent.vaultId ||
      (address && address !== intent.destination) ||
      !amount ||
      solLamports(amount) !== solLamports(intent.amount)
    ) {
      throw new Error("Fireblocks transaction does not match the configured SDP transfer intent");
    }
    return tx;
  }

  async find(actor: string, fireblocksId: string): Promise<Approval | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({
        pageSize: "30",
        includeUserApproved: "true",
        quorumStatusMode: "SUMMARY",
      });
      if (cursor) query.set("pageCursor", cursor);
      const uri = `/v1/approvals?${query}`;
      const result = approvalPage.parse(await (await this.request(actor, uri)).json());
      for (const item of result.data) {
        const payload = approvalPayload.parse(JSON.parse(item.requestPayload));
        if (
          payload.requestType === this.binding.requestType &&
          readPath(payload.requestData, this.binding.transactionIdPath) === fireblocksId
        )
          return { item, payload };
      }
      if (!result.next) return undefined;
      cursor = result.next;
    }
    throw new Error("Fireblocks approval queue exceeded the QA scan limit");
  }

  async vote(actor: string, intent: TransferIntent, expectedFireblocksId: string, decision: Vote) {
    await this.verifyWorkspace(actor);
    const tx = await this.transaction(actor, intent);
    if (tx.id !== expectedFireblocksId || tx.status !== "PENDING_AUTHORIZATION")
      throw new Error("The expected Fireblocks transaction is not awaiting authorization");
    const approval = await this.find(actor, tx.id);
    if (
      !approval ||
      approval.payload.expiresAt <= Math.floor(Date.now() / 1000) ||
      approval.item.quorumStatus?.requestStatus !== "PENDING"
    )
      throw new Error("No unexpired pending approval is correlated to this Fireblocks transaction");
    const txAddress = tx.destinationAddress || tx.destination?.oneTimeAddress?.address;
    const approvalAddress = this.binding.destinationPath
      ? readPath(approval.payload.requestData, this.binding.destinationPath)
      : undefined;
    if (
      (!txAddress && approvalAddress !== intent.destination) ||
      (approvalAddress !== undefined && approvalAddress !== intent.destination)
    )
      throw new Error("Could not verify the destination before casting the Fireblocks vote");
    if (approval.item.userStatus === approvedUser && decision === "approve")
      return "already-approved";
    if (approval.item.userStatus !== pendingUser)
      throw new Error("This Fireblocks user cannot vote on the request");
    const quorum = approval.item.quorumStatus.quorum;
    if (quorum.type !== "SIMPLE" || quorum.threshold !== 2)
      throw new Error("This Fireblocks approval is not using the expected 2-of-3 policy");
    const uri = `/v1/approvals/${encodeURIComponent(approval.payload.requestId)}/${decision}`;
    await this.request(actor, uri, { decision, approval });
    return "submitted";
  }
}

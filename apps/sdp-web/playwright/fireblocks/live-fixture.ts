import { createPrivateKey, randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ONCHAIN_TRANSFER_STATUSES } from "@sdp/types/payments";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import {
  FireblocksApprovalController,
  identifier,
  payloadBindingSchema,
  solAmount,
  solLamports,
} from "./approvals";
import { qaChain, transferLamports } from "./qa-chain";

const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const absolutePath = z.string().refine(isAbsolute);
const localOrigin = z.url().refine((value) => {
  const url = new URL(value);
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.origin === value;
});
const voter = z.object({
  userId: identifier,
  apiKeyFile: absolutePath,
  approvalKeyId: identifier,
  approvalKeyFile: absolutePath,
});
const liveConfig = z.strictObject({
  scenario: z.enum(["approve", "reject", "expire"]),
  allowMainnetTransfer: z.boolean(),
  webOrigin: localOrigin,
  apiOrigin: localOrigin,
  sdpApiKeyFile: absolutePath,
  storageState: absolutePath,
  receipt: absolutePath,
  projectId: identifier,
  walletId: identifier,
  source: address,
  destination: address,
  amount: solAmount,
  rpcUrl: z.url({ protocol: /^https$/ }),
  workspaceId: identifier,
  initiatorId: identifier,
  vaultId: identifier,
  requestBinding: payloadBindingSchema,
  voters: z.object({ A: voter, B: voter, C: voter }),
  terminalTimeoutMs: z.number().int().min(30_000).max(3_600_000),
});
type LiveConfig = z.infer<typeof liveConfig>;

const envelope = <T extends z.ZodType>(data: T) => z.object({ data });
const walletSchema = z.object({
  id: identifier,
  provider: z.literal("fireblocks"),
  custodyConnectionId: identifier,
  publicKey: address,
  status: z.literal("active"),
  isRuntimeExecutionAllowed: z.literal(true),
});
const transferSchema = z.object({
  id: identifier,
  custodyWalletId: identifier,
  source: address,
  destination: address,
  token: z.string(),
  amount: solAmount,
  status: z.enum(ONCHAIN_TRANSFER_STATUSES),
  signature: z.string().nullable(),
  fireblocks: z
    .object({
      transactionId: identifier.nullable(),
      status: z.string(),
      subStatus: z.string().nullable(),
    })
    .optional(),
});

export async function loadLiveFixture() {
  const configPath = process.env.FIREBLOCKS_QA_CONFIG;
  if (!configPath) throw new Error("Set FIREBLOCKS_QA_CONFIG to an isolated Fireblocks QA fixture");
  const config = liveConfig.parse(JSON.parse(await readFile(configPath, "utf8")));
  if (config.source === config.destination || solLamports(config.amount) === 0n)
    throw new Error("Use a positive SOL amount and a distinct QA destination");
  const actors = await Promise.all(
    Object.entries(config.voters).map(
      async ([name, actor]) =>
        [
          name,
          {
            userId: actor.userId,
            apiKey: createPrivateKey(await readFile(actor.apiKeyFile)),
            approvalKeyId: actor.approvalKeyId,
            approvalKey: createPrivateKey(await readFile(actor.approvalKeyFile)),
          },
        ] as const
    )
  );
  const approvals = new FireblocksApprovalController(
    "https://api.fireblocks.io",
    config.workspaceId,
    config.requestBinding,
    new Map(actors)
  );
  const apiKey = z
    .string()
    .startsWith("sk_")
    .parse((await readFile(config.sdpApiKeyFile, "utf8")).trim());
  return { config, approvals, sdp: new SdpQaTransfers(config, apiKey) };
}

export class SdpQaTransfers {
  private readonly chain: ReturnType<typeof qaChain>;

  constructor(
    private readonly config: LiveConfig,
    private readonly apiKey: string
  ) {
    this.chain = qaChain({
      environment: "production",
      projectId: config.projectId,
      rpcUrl: config.rpcUrl,
    });
  }

  private async request(uri: string, submit?: { body: string; key: string }) {
    const headers = new Headers({ Authorization: `Bearer ${this.apiKey}` });
    if (submit) {
      headers.set("Content-Type", "application/json");
      headers.set("Idempotency-Key", submit.key);
    }
    let response: Response;
    try {
      response = await fetch(`${this.config.apiOrigin}${uri}`, {
        method: submit ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers,
        body: submit?.body,
      });
    } catch {
      throw new Error(
        "SDP request did not return a response. Preserve the receipt and reconcile the original."
      );
    }
    if (!response.ok)
      throw new Error(`SDP returned HTTP ${response.status}. Inspect the original attempt.`);
    return response.json();
  }

  async preflight() {
    const query = new URLSearchParams({
      provider: "fireblocks",
      view: "summary",
      includeBalances: "false",
    });
    const [scope, wallets, balance] = await Promise.all([
      this.request("/v1/integrations"),
      this.request(`/v1/wallets?${query}`),
      this.chain.balance(this.config.source),
    ]);
    envelope(z.object({ environment: z.literal("production") })).parse(scope);
    const { data } = envelope(
      z.object({ wallets: z.array(z.object({ id: identifier }).loose()) })
    ).parse(wallets);
    const wallet = walletSchema.parse(data.wallets.find(({ id }) => id === this.config.walletId));
    if (wallet.publicKey !== this.config.source)
      throw new Error("SDP wallet does not match the QA fixture");
    if (balance < solLamports(this.config.amount))
      console.warn("The QA vault balance is below the requested SOL amount.");
  }

  private assertTransfer(response: unknown, expectedId?: string) {
    const {
      data: { transfer },
    } = envelope(z.object({ transfer: transferSchema })).parse(response);
    if (
      (expectedId && transfer.id !== expectedId) ||
      transfer.custodyWalletId !== this.config.walletId ||
      transfer.source !== this.config.source ||
      transfer.destination !== this.config.destination ||
      transfer.token !== SOL_MINT ||
      solLamports(transfer.amount) !== solLamports(this.config.amount)
    )
      throw new Error("SDP transfer does not match the QA receipt");
    return transfer;
  }

  async get(id: string) {
    return this.assertTransfer(
      await this.request(`/v1/payments/transfers/${encodeURIComponent(id)}`),
      id
    );
  }

  async submit() {
    const { config } = this;
    if (!config.allowMainnetTransfer)
      throw new Error("Set allowMainnetTransfer only for an intentional QA payment");
    const key = randomUUID();
    const body = {
      sourceCustodyWalletId: config.walletId,
      destination: config.destination,
      token: "SOL",
      amount: config.amount,
    };
    // A prior attempt, even one with an unknown response, blocks a second submit.
    const receipt = await open(config.receipt, "wx", 0o600);
    try {
      await receipt.writeFile(
        `${JSON.stringify({
          createdAt: new Date().toISOString(),
          projectId: config.projectId,
          source: config.source,
          idempotencyKey: key,
          body,
        })}\n`
      );
      await receipt.sync();
      const response = await this.request("/v1/payments/transfers/execute", {
        body: JSON.stringify(body),
        key,
      });
      const transfer = this.assertTransfer(response);
      await receipt.appendFile(`${JSON.stringify({ transferId: transfer.id })}\n`);
      await receipt.sync();
      return transfer;
    } finally {
      await receipt.close();
    }
  }

  async settledOnChain(signature: string) {
    const result = await this.chain.receipt(signature);
    if (result === null) return false;
    const transaction = z
      .object({
        meta: z.object({ err: z.null() }),
        transaction: z.object({
          signatures: z.array(z.string()),
          message: z.object({
            instructions: z.array(
              z
                .object({
                  program: z.string().optional(),
                  parsed: z.unknown(),
                })
                .loose()
            ),
          }),
        }),
      })
      .parse(result).transaction;
    const parsedTransfer = z.object({
      type: z.literal("transfer"),
      info: z.object({ source: address, destination: address, lamports: transferLamports }),
    });
    const transfers = transaction.message.instructions.flatMap(({ program, parsed }) => {
      if (program !== "system") return [];
      const result = parsedTransfer.safeParse(parsed);
      return result.success ? [result.data.info] : [];
    });
    const [transfer] = transfers;
    if (
      transaction.signatures[0] !== signature ||
      transfers.length !== 1 ||
      !transfer ||
      transfer.source !== this.config.source ||
      transfer.destination !== this.config.destination ||
      transfer.lamports !== solLamports(this.config.amount)
    )
      throw new Error(
        "Confirmed Solana transaction does not contain exactly one expected transfer"
      );
    return true;
  }
}

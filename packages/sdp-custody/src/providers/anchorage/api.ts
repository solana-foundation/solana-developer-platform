import type { AnchorageWithdrawalIntent } from "@sdp/types/anchorage";
import { isAddress, signature } from "@solana/kit";
import { z } from "zod";
import { custodyClusterConfig } from "#/cluster-config";
import { ProviderCallError, parseAnswer, type Transfer, unexpectedAnswer } from "#/outcome";
import type { Send } from "#/provider";

const id = z.string().min(1).max(256);
const solanaAddress = z.string().refine(isAddress);
const signedAmount = z.object({ quantity: z.string().regex(/^-?\d+(?:\.\d+)?$/), assetType: id });
export const anchorageWalletSchema = z.object({
  data: z.object({
    walletId: id,
    vaultId: id,
    networkId: id,
    type: z.literal("WALLET"),
    isArchived: z.boolean(),
    depositAddress: z.object({ address: solanaAddress }),
  }),
});
export const anchorageTransactionSchema = z.object({
  id,
  walletId: id,
  assetType: id,
  transactionType: z.literal("WITHDRAW"),
  description: z.string(),
  status: z.enum([
    "INITIATING",
    "NEEDS_APPROVAL",
    "INPROGRESS",
    "SUCCESS",
    "FAILURE",
    "REJECTED",
    "EXPIRED",
  ]),
  amount: signedAmount,
  destinationAddresses: z.array(solanaAddress).optional(),
  blockchainTxId: z.string().optional(),
  fee: signedAmount.optional(),
});
export type AnchorageTransaction = z.infer<typeof anchorageTransactionSchema>;
export const anchorageCreatedSchema = z.object({ data: z.object({ withdrawalId: id }) });
const destinationSchema = z.object({
  id,
  type: z.literal("crypto"),
  crypto: z.object({
    address: solanaAddress,
    networkId: id,
    assetType: id,
    isNetworkLevel: z.boolean(),
    memo: z.string().optional(),
  }),
});
const pageSchema = z.object({
  data: z.array(z.unknown()),
  page: z.object({ next: z.string().nullable() }),
});

/** Never follow a provider URL with credentials; keep only the expected endpoint and cursor. */
export async function anchoragePages(send: Send, path: string): Promise<unknown[]> {
  const base = new URL(`${custodyClusterConfig().anchorage.origin}${path}`);
  let next = path;
  const visited = new Set<string>();
  const rows: unknown[] = [];
  for (let page = 0; page < 10; page += 1) {
    if (visited.has(next)) throw new ProviderCallError("unreadable_answer", null);
    visited.add(next);
    const answer = parseAnswer(pageSchema, await send({ method: "GET", path: next }));
    rows.push(...answer.data);
    if (answer.page.next === null) return rows;
    const url = new URL(answer.page.next, base);
    if (
      url.origin !== base.origin ||
      url.pathname !== base.pathname ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new ProviderCallError("unreadable_answer", null);
    for (const [key, value] of base.searchParams) {
      if (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value)
        throw new ProviderCallError("unreadable_answer", null);
    }
    for (const key of url.searchParams.keys()) {
      if (!base.searchParams.has(key) && key !== "afterId")
        throw new ProviderCallError("unreadable_answer", null);
    }
    if (url.searchParams.getAll("afterId").length > 1)
      throw new ProviderCallError("unreadable_answer", null);
    next = `${url.pathname}${url.search}`;
  }
  // A truncated page is not proof of absence. Leave recovery pending, never resubmit.
  throw new ProviderCallError("unreadable_answer", null);
}

export type AnchorageWallet = z.infer<typeof anchorageWalletSchema>["data"];
export async function readAnchorageWallet(send: Send, walletId: string): Promise<AnchorageWallet> {
  const wallet = parseAnswer(
    anchorageWalletSchema,
    await send({ method: "GET", path: `/v2/wallets/${encodeURIComponent(walletId)}` })
  ).data;
  if (
    wallet.walletId !== walletId ||
    wallet.isArchived ||
    wallet.networkId !== custodyClusterConfig().anchorage.network
  )
    throw new ProviderCallError("conflict", null);
  return wallet;
}

/** Match a live provider asset by network and exact mint, never a token symbol. */
export async function resolveAnchorageAsset(send: Send, mint: string | null) {
  const assets = parseAnswer(
    z.object({
      data: z.array(
        z.object({
          assetType: id,
          networkId: id.optional(),
          decimals: z.number().int().min(0).max(18),
          onchainIdentifier: z.string().optional(),
        })
      ),
    }),
    await send({ method: "GET", path: "/v2/asset-types" })
  ).data;
  const matches = assets.filter(
    (asset) =>
      asset.networkId === custodyClusterConfig().anchorage.network &&
      (mint === null
        ? asset.assetType === "SOL" && asset.onchainIdentifier === undefined
        : asset.onchainIdentifier === mint)
  );
  const match = matches[0];
  if (matches.length !== 1 || match === undefined) throw new ProviderCallError("rejected", null);
  return match;
}

/** Only approved destinations are returned by this endpoint. No recipient AML data is persisted. */
export async function findAnchorageDestination(
  send: Send,
  assetId: string,
  address: string
): Promise<z.infer<typeof destinationSchema>> {
  const rows = await anchoragePages(
    send,
    `/v2/trusted_destinations?assetTypeId=${encodeURIComponent(assetId)}&limit=100`
  );
  const matches = rows
    .map((row) => destinationSchema.parse(row))
    .filter(
      (row) =>
        row.crypto.address === address &&
        row.crypto.networkId === custodyClusterConfig().anchorage.network &&
        (row.crypto.isNetworkLevel || row.crypto.assetType === assetId)
    );
  const match = matches[0];
  if (matches.length !== 1 || match === undefined || match.crypto.memo)
    throw new ProviderCallError("rejected", null);
  return match;
}

/** Re-read the immutable destination binding immediately before submission. */
export async function verifyAnchorageDestination(
  send: Send,
  destinationId: string,
  assetId: string,
  address: string
) {
  const response = await send({
    method: "GET",
    path: `/v2/trusted_destinations/${encodeURIComponent(destinationId)}`,
  });
  const row = parseAnswer(z.object({ data: destinationSchema }), response).data;
  if (
    row.id !== destinationId ||
    row.crypto.address !== address ||
    row.crypto.networkId !== custodyClusterConfig().anchorage.network ||
    (!row.crypto.isNetworkLevel && row.crypto.assetType !== assetId) ||
    row.crypto.memo
  )
    throw new ProviderCallError("conflict", response.status);
}

/** Anchorage amounts are negative on a withdrawal's source row, including fees. */
function debitMagnitude(value: string): string {
  if (!/^-\d+(?:\.\d+)?$/.test(value)) throw new ProviderCallError("unreadable_answer", null);
  return value.slice(1);
}

/** A history description is only a correlation hint: verify the complete payment before cancellation. */
export function verifyAnchorageTransferIntent(
  row: AnchorageTransaction,
  intent: AnchorageWithdrawalIntent
): void {
  const normalize = (value: string) =>
    value
      .replace(/^0+(?=\d)/, "")
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "");
  if (
    normalize(debitMagnitude(row.amount.quantity)) !== normalize(intent.amount) ||
    row.destinationAddresses?.length !== 1 ||
    row.destinationAddresses[0] !== intent.destinationAddress
  )
    throw new ProviderCallError("conflict", 200);
}

export function anchorageTransfer(row: AnchorageTransaction): Transfer {
  const common = { providerId: row.id, providerStatus: row.status, providerSubStatus: null };
  switch (row.status) {
    case "INITIATING":
    case "NEEDS_APPROVAL":
      return { ...common, phase: "pending" };
    case "INPROGRESS":
      return { ...common, phase: "executing" };
    case "REJECTED":
      return { ...common, phase: "cancelled" };
    case "FAILURE":
    case "EXPIRED":
      return { ...common, phase: "failed", reason: "provider" };
    case "SUCCESS": {
      const destinationAddress = row.destinationAddresses?.[0];
      if (
        destinationAddress === undefined ||
        !row.blockchainTxId ||
        row.destinationAddresses?.length !== 1 ||
        row.amount.assetType !== row.assetType
      )
        throw new ProviderCallError("unreadable_answer", null);
      const amount = debitMagnitude(row.amount.quantity);
      return {
        ...common,
        phase: "completed",
        settlement: {
          signature: signature(row.blockchainTxId),
          destinationAddress,
          amount,
          netAmount: amount,
          requestedAmount: null,
          networkFee: row.fee
            ? { asset: row.fee.assetType, amount: debitMagnitude(row.fee.quantity) }
            : null,
        },
      };
    }
  }
}

export async function rejectAnchorageTransaction(send: Send, providerId: string): Promise<boolean> {
  const response = await send({
    method: "POST",
    path: `/v2/transactions/${encodeURIComponent(providerId)}/reject`,
  });
  if (response.status === 204) return true;
  if (response.status === 409) return false;
  throw unexpectedAnswer(response);
}

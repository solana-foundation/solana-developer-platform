import { VerifyError } from "#/error";
import { parseRpcResponse } from "#/responses";
import type { Account } from "#/types";

const MAX_ACCOUNTS_PER_FETCH = 100;

/// Reads at `processed`, as the Rust client and the service do.
export async function getMultipleAccounts(
  rpc: string,
  addresses: string[]
): Promise<(Account | null)[]> {
  const chunks = Array.from(
    { length: Math.ceil(addresses.length / MAX_ACCOUNTS_PER_FETCH) },
    (_, index) =>
      addresses.slice(index * MAX_ACCOUNTS_PER_FETCH, (index + 1) * MAX_ACCOUNTS_PER_FETCH)
  );
  const answers = await Promise.all(chunks.map((chunk) => fetchChunk(rpc, chunk)));

  return answers.flat();
}

async function fetchChunk(rpc: string, addresses: string[]): Promise<(Account | null)[]> {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [addresses, { encoding: "base64", commitment: "processed" }],
    }),
  });
  const body = parseRpcResponse(await response.json(), response.status);

  if (body.kind === "error") {
    throw new VerifyError("rpc", `getMultipleAccounts failed: ${body.message}`);
  }

  if (body.accounts.length !== addresses.length) {
    throw new VerifyError("rpc", `getMultipleAccounts failed: ${response.status}`);
  }

  return body.accounts.map((account) =>
    account === null
      ? null
      : {
          owner: account.owner,
          lamports: BigInt(account.lamports),
          data: Uint8Array.from(atob(account.data[0]), (character) => character.charCodeAt(0)),
        }
  );
}

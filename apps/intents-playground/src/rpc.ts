// The surfnet's JSON-RPC, which the dev server forwards from `/rpc`.

export const SURFNET_RPC = "/rpc";

/// The JSON answer of one call. The caller reads its `result` or its `error`.
export async function surfnetRpc(method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(SURFNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  return response.json();
}

import { withRpcReadContext } from "@sdp/rpc/read-context";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import { PLUME_PROGRAMS, PLUME_VAULTS, type PlumeVaultDeployment } from "@sdp/types/plume-programs";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import {
  address,
  createSolanaRpcFromTransport,
  getAddressEncoder,
  type RpcTransport,
} from "@solana/kit";
import { z } from "zod";

const [firstVault, secondVault] = PLUME_VAULTS,
  usdcMint = wellKnownMint("USDC", "mainnet-beta");
if (!firstVault || !secondVault || !usdcMint) throw new Error("Missing pinned deployment fixture");
export const nOpal: PlumeVaultDeployment = firstVault;
export const nBnd: PlumeVaultDeployment = secondVault;
export const usdc: string = usdcMint;
export const fixtureOwner = "11111111111111111111111111111112";
const tokenProgram = SPL_TOKEN_PROGRAMS["spl-token"];

interface FixtureAccount {
  bytes: Buffer;
  program: string;
}

const pubkey = (value: string) => Buffer.from(getAddressEncoder().encode(address(value)));
function token(mint: string, ownerAddress: string, balance: bigint) {
  const bytes = Buffer.alloc(165);
  pubkey(mint).copy(bytes);
  pubkey(ownerAddress).copy(bytes, 32);
  bytes.writeBigUInt64LE(balance, 64);
  bytes[108] = 1;
  return bytes;
}
function mint() {
  const bytes = Buffer.alloc(82);
  bytes[44] = 6;
  bytes[45] = 1;
  return bytes;
}

const rpcRequestSchema = z.object({
  method: z.string(),
  params: z.array(z.unknown()),
  id: z.union([z.string(), z.number()]),
});

export async function plumeChainFixture(deployments: readonly PlumeVaultDeployment[] = [nOpal]) {
  const accounts = new Map<string, FixtureAccount | null>();
  const shareAccounts = new Map<string, string>();
  function setShares(shares: bigint, shareMint: string = nOpal.shareMint, accountMint = shareMint) {
    const shareAta = shareAccounts.get(shareMint);
    if (shareAta === undefined) throw new Error(`Unknown fixture mint ${shareMint}`);
    accounts.set(shareAta, {
      bytes: token(accountMint, fixtureOwner, shares),
      program: tokenProgram,
    });
  }
  accounts.set(usdc, { bytes: mint(), program: tokenProgram });
  for (const deployment of deployments) {
    const store = Buffer.alloc(113);
    Buffer.from([195, 215, 104, 134, 185, 195, 240, 114]).copy(store);
    store.writeBigUInt64LE(1n, 9);
    pubkey(deployment.shareMint).copy(store, 17);
    pubkey(deployment.tokenEscrow).copy(store, 49);
    pubkey(PLUME_PROGRAMS.endpoint).copy(store, 81);
    accounts.set(deployment.oftStore, { bytes: store, program: PLUME_PROGRAMS.oft });
    accounts.set(deployment.tokenEscrow, {
      bytes: token(deployment.shareMint, deployment.oftStore, 100_000_000n),
      program: tokenProgram,
    });
    accounts.set(deployment.shareMint, { bytes: mint(), program: tokenProgram });
    shareAccounts.set(
      deployment.shareMint,
      await deriveAssociatedTokenAddress(fixtureOwner, deployment.shareMint, tokenProgram)
    );
    setShares(10_000_000n, deployment.shareMint);
  }
  const requests: Array<{ method: string; keys: string[] }> = [];
  let failNext = false;
  const transport: RpcTransport = async <T>({
    payload,
  }: Parameters<RpcTransport>[0]): Promise<T> => {
    const p = rpcRequestSchema.parse(payload);
    if (p.method !== "getMultipleAccounts") {
      requests.push({ method: p.method, keys: [] });
      throw new Error(`Unexpected Plume fixture method ${p.method}`);
    }
    const keys = z.array(z.string()).parse(p.params[0]);
    requests.push({ method: p.method, keys });
    if (failNext) {
      failNext = false;
      throw new Error("RPC unavailable");
    }
    const result = {
      context: { slot: 1n },
      value: keys.map((key) => {
        const account = accounts.get(key);
        if (account === undefined) throw new Error(`Unexpected Plume fixture account ${key}`);
        if (account === null) return null;
        return {
          owner: account.program,
          data: [account.bytes.toString("base64"), "base64"],
          lamports: 1n,
          executable: false,
          space: BigInt(account.bytes.length),
        };
      }),
    };
    // SAFETY: this test transport supplies exactly the JSON-RPC envelope for this one Kit method.
    return { jsonrpc: "2.0", id: p.id, result } as T;
  };
  const rpc: SolanaRpc = createSolanaRpcFromTransport(withRpcReadContext(transport));
  return {
    rpc,
    get methods() {
      return requests.map(({ method }) => method);
    },
    get batches() {
      return requests.map(({ keys }) => keys);
    },
    get keyCounts() {
      return requests.map(({ keys }) => keys.length);
    },
    failNext() {
      failNext = true;
    },
    setShares,
    async setHolding(holder: string, shareMint: string, shares: bigint | null) {
      const shareAta = await deriveAssociatedTokenAddress(holder, shareMint, tokenProgram);
      accounts.set(
        shareAta,
        shares === null ? null : { bytes: token(shareMint, holder, shares), program: tokenProgram }
      );
      return shareAta;
    },
    removeAccount(key: string) {
      accounts.set(key, null);
    },
  };
}

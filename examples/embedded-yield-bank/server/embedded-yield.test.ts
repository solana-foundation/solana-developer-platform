import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/dashboard/route";
import type { YieldPosition, YieldStrategy } from "@/types";
import * as env from "./env";
import * as solana from "./solana";

const strategy: YieldStrategy = {
  id: "strategy",
  provider: "kamino",
  providerReference: "vault",
  name: "USDC",
  sourceKind: "defi",
  depositMints: ["usdc"],
  liquidityTerm: "instant",
  status: "active",
  hostCluster: "devnet",
  fundable: true,
  capabilities: { deposit: true },
  depositSlippage: null,
  withdrawalSlippage: null,
};

afterEach(() => vi.restoreAllMocks());

it.each([200, 503])(
  "keeps balances available when the optional earnings read returns %s",
  async (status) => {
    const owner = await generateKeyPairSigner();
    vi.spyOn(env, "getConfig").mockReturnValue({
      SDP_API_BASE_URL: "https://sdp.example.invalid",
      SDP_API_KEY: "key",
      DEMO_WALLET_PRIVATE_KEY: "unused",
      SOLANA_CLUSTER: "devnet",
      SOLANA_RPC_URL: "https://rpc.example.invalid",
      DEMO_STRATEGY_ID: strategy.id,
    });
    vi.spyOn(env, "getDemoSigner").mockResolvedValue(owner);
    vi.spyOn(solana, "assertRpcCluster").mockResolvedValue(undefined);
    vi.spyOn(solana, "readTokenBalance").mockResolvedValue({
      mint: "usdc",
      symbol: "USDC",
      amount: "20",
      decimals: 6,
    });
    const position: YieldPosition = {
      id: "position",
      ownerAddress: owner.address,
      provider: strategy.provider,
      providerReference: strategy.providerReference,
      label: "USDC",
      tokenMint: "usdc",
      shareMint: "shares",
      createdAt: "2026-11-18T12:00:00.000Z",
      closedAt: null,
      shares: "5",
      tokenValue: "6",
    };

    const fetchSdp = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname === "/v1/earn/discovery")
          return Response.json({ data: { strategies: [strategy], total: 1 } });
        if (pathname === "/v1/operations")
          return Response.json({ data: { operations: [], nextCursor: null } });
        if (pathname !== "/v1/earn/positions")
          throw new Error(`Unexpected request: ${pathname}`);
        if (searchParams.has("includeSummary")) {
          if (status !== 200) return Response.json({}, { status });
          return Response.json({
            data: {
              summary: {
                totalsByStrategy: [
                  {
                    provider: strategy.provider,
                    providerReference: strategy.providerReference,
                    totalsByToken: [{ tokenMint: "usdc", earned: "1" }],
                  },
                ],
              },
            },
          });
        }
        return Response.json({
          data: {
            positions: [
              { ...position, source: { ownerAddress: owner.address } },
            ],
            hasMore: false,
            nextCursor: null,
          },
        });
      });

    const response = await GET();
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({
      checking: { balance: "20" },
      savings: { balance: "6", position },
      total: "26",
    });
    expect(data.savings.earned).toBe(status === 200 ? "1" : undefined);
    expect(fetchSdp).toHaveBeenCalledWith(
      expect.stringContaining("includeSummary=true"),
      expect.anything()
    );
  }
);

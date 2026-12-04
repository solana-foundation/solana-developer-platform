import { runInClusterScope } from "@sdp/rpc/scope";
import { WALLET_FAUCET_FAILURE_REASONS, type WalletFaucetResponse } from "@sdp/types/custody";
import { SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installClusterRpcResponder,
  type SignatureStatusesRead,
  type StubSignatureStatus,
  signatureStatusesRead,
  signatureStatusesReply,
} from "@/test/helpers/cluster-rpc";
import { syntheticAddress, syntheticSignature } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import { requestDevnetFaucetAirdrop, requestDevnetStablecoinDrip } from "./devnet-faucet";

const AIRDROP_SIGNATURE = syntheticSignature(1);
const CONFIRMATION_WINDOW_MS = 15_000;

const PROCESSED_STATUS = {
  slot: 100,
  confirmations: 0,
  confirmationStatus: "processed",
  err: null,
} as const satisfies StubSignatureStatus;

const CONFIRMED_STATUS = {
  slot: 101,
  confirmations: 1,
  confirmationStatus: "confirmed",
  err: null,
} as const satisfies StubSignatureStatus;

describe("requestDevnetFaucetAirdrop", () => {
  const rpc = installClusterRpcResponder();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    rpc.answer("requestAirdrop", AIRDROP_SIGNATURE);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function statusReads(): SignatureStatusesRead[] {
    return rpc.requests
      .filter((request) => request.method === "getSignatureStatuses")
      .map(signatureStatusesRead);
  }

  function airdropRequestCount(): number {
    return rpc.calls.filter((call) => call.method === "requestAirdrop").length;
  }

  function respondStatusPerRead(statusForRead: (readNumber: number) => StubSignatureStatus): void {
    rpc.respond("getSignatureStatuses", () =>
      signatureStatusesReply([statusForRead(statusReads().length)])
    );
  }

  async function airdropThroughConfirmationWindow(): Promise<WalletFaucetResponse> {
    const airdrop = runInClusterScope(
      { projectId: "prj_devnet_faucet_sandbox", environment: "sandbox" },
      () => requestDevnetFaucetAirdrop(syntheticAddress(1))
    );
    await vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS);
    return airdrop;
  }

  it("refuses a production scope before any RPC call", async () => {
    await expect(
      runInClusterScope(
        { projectId: "prj_devnet_faucet_production", environment: "production" },
        () => requestDevnetFaucetAirdrop(syntheticAddress(1))
      )
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
      details: { reason: "faucet_devnet_only", cluster: "mainnet-beta" },
    });
    expect(rpc.calls).toEqual([]);
  });

  it("returns confirmed once a status read reaches confirmed commitment", async () => {
    respondStatusPerRead((readNumber) => (readNumber === 1 ? PROCESSED_STATUS : CONFIRMED_STATUS));

    await expect(airdropThroughConfirmationWindow()).resolves.toEqual({
      asset: "sol",
      signature: AIRDROP_SIGNATURE,
      status: "confirmed",
      lamports: "1000000000",
    });
    expect(airdropRequestCount()).toBe(1);
    const airdropStatusRead = {
      cluster: "devnet",
      signatures: [AIRDROP_SIGNATURE],
      searchTransactionHistory: false,
    };
    expect(statusReads()).toEqual([airdropStatusRead, airdropStatusRead]);
  });

  it("returns failed when the airdrop landed with an error", async () => {
    rpc.respondSignatureStatuses(() => ({
      ...CONFIRMED_STATUS,
      err: { InstructionError: [0, "InsufficientFunds"] },
    }));

    await expect(airdropThroughConfirmationWindow()).resolves.toEqual({
      asset: "sol",
      signature: AIRDROP_SIGNATURE,
      status: "failed",
      lamports: "1000000000",
    });
    expect(statusReads()).toHaveLength(1);
  });

  it("keeps polling past a status read the endpoint fails", async () => {
    rpc.respond("getSignatureStatuses", () =>
      statusReads().length === 1
        ? {
            error: {
              code: SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
              message: "Node is unhealthy",
            },
          }
        : signatureStatusesReply([CONFIRMED_STATUS])
    );

    await expect(airdropThroughConfirmationWindow()).resolves.toEqual({
      asset: "sol",
      signature: AIRDROP_SIGNATURE,
      status: "confirmed",
      lamports: "1000000000",
    });
    expect(statusReads()).toHaveLength(2);
  });

  it("returns timeout when the airdrop never confirms within the window", async () => {
    respondStatusPerRead(() => PROCESSED_STATUS);

    await expect(airdropThroughConfirmationWindow()).resolves.toEqual({
      asset: "sol",
      signature: AIRDROP_SIGNATURE,
      status: "timeout",
      lamports: "1000000000",
    });
    expect(airdropRequestCount()).toBe(1);
    expect(statusReads()).toHaveLength(14);
  });
});

describe("requestDevnetStablecoinDrip", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function dripInSandbox(apiKey: string | undefined) {
    vi.stubEnv("CIRCLE_FAUCET_API_KEY", apiKey);
    return runInClusterScope({ projectId: "prj_devnet_drip_sandbox", environment: "sandbox" }, () =>
      requestDevnetStablecoinDrip(syntheticAddress(1), "usdc")
    );
  }

  it("refuses a production scope before calling Circle", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      runInClusterScope(
        { projectId: "prj_devnet_drip_production", environment: "production" },
        () => requestDevnetStablecoinDrip(syntheticAddress(1), "usdc")
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN", details: { reason: "faucet_devnet_only" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a blank key before calling Circle", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(dripInSandbox("  ")).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the key as a bearer token and answers requested on 204", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(dripInSandbox("circle-faucet-fixture")).resolves.toEqual({
      asset: "usdc",
      status: "requested",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const init = required(required(fetchMock.mock.calls[0])[1]);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer circle-faucet-fixture");
  });

  it("treats Circle's 400 limit refusal as unavailable, not a limit, without echoing its wording", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 5, message: "Limit Exceeded" }), { status: 400 })
      )
    );

    await expect(dripInSandbox("circle-faucet-fixture")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      details: { reason: WALLET_FAUCET_FAILURE_REASONS.notSent },
    });
  });

  it("answers PROVIDER_NOT_CONFIGURED when Circle refuses the key (account not upgraded)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ code: 3, message: "Forbidden" }), { status: 403 })
      )
    );

    await expect(dripInSandbox("circle-faucet-fixture")).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
    });
  });

  it("maps any other refusal or an unreachable Circle to SERVICE_UNAVAILABLE", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500 }))
    );
    await expect(dripInSandbox("circle-faucet-fixture")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      })
    );
    await expect(dripInSandbox("circle-faucet-fixture")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
  });
});

describe("requestDevnetStablecoinDrip from Paxos", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["pyusd", "PYUSD"],
    ["usdg", "USDG"],
  ] as const)("asks Paxos's faucet for %s with no key", async (asset, token) => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ id: "transfer" }))
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      runInClusterScope({ projectId: "prj_paxos_drip_sandbox", environment: "sandbox" }, () =>
        requestDevnetStablecoinDrip(syntheticAddress(1), asset)
      )
    ).resolves.toEqual({ asset, status: "requested" });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = required(fetchMock.mock.calls[0]);
    const init = required(options);
    expect(String(url)).toBe("https://api.sandbox.paxos.com/v2/treasury/faucet/transfers");
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual({
      token,
      network: "SOLANA",
      address: syntheticAddress(1),
    });
  });

  it("maps Paxos's 429 to RATE_LIMITED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 429 }))
    );

    await expect(
      runInClusterScope({ projectId: "prj_paxos_drip_sandbox", environment: "sandbox" }, () =>
        requestDevnetStablecoinDrip(syntheticAddress(1), "usdg")
      )
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

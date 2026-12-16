import { runInClusterScope } from "@sdp/rpc/scope";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, aroundEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/idempotency";
import type { MoneyAdmissionDecision } from "@/lib/money-admission";
import { env } from "@/test/helpers/env";
import {
  fireblocksProposalAccess,
  TEST_FIREBLOCKS_INTENT as intent,
} from "@/test/helpers/fireblocks-transfers";
import { required } from "@/test/helpers/required";
import { fromProvider, safeProxyBase } from "@/test/helpers/safe-proxy";
import {
  admittedTransferProposer,
  ProposalNotSentError,
  proposalCanceller,
  proposalReader,
  proposalRecovery,
} from "./admitted-transfer-proposer";

const FIREBLOCKS_API = safeProxyBase("fireblocks", "devnet");
const CREDENTIAL_REF = "projects/sdp-test/secrets/pcred_test_fireblocks/versions/1";
const { address: SOURCE } = await generateKeyPairSigner();
const { address: DESTINATION } = await generateKeyPairSigner();
const access = fireblocksProposalAccess({ publicKey: SOURCE, credentialRef: CREDENTIAL_REF });
const request = {
  externalId: "xfr_1",
  intent,
  sourceAddress: SOURCE,
  destination: DESTINATION,
  amount: "0.01",
  memo: "rent",
};
const context = {
  provider: "fireblocks" as const,
  movement: "payments.transfer" as const,
  organizationId: "org_1",
  projectId: "prj_1",
  custodyWalletId: "cwlt_1",
  address: SOURCE,
};
const admitted: MoneyAdmissionDecision = { admitted: true };
const refused: MoneyAdmissionDecision = { admitted: false, reason: "movement_disabled" };
/** Fireblocks' answer about the transfer SDP created as xfr_1 from vault 0. */
const detail = {
  id: "provider-transaction",
  externalTxId: request.externalId,
  status: "PENDING_SIGNATURE",
  operation: "TRANSFER",
  assetId: intent.assetId,
  source: { type: "VAULT_ACCOUNT", id: intent.vaultAccountId },
};

/** Fireblocks answering a create, a read of `read`, and a cancellation. */
function fireblocks(read: JsonValue) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (init?.method !== "POST") return fromProvider(read);
    return fromProvider(
      String(url).endsWith("/cancel") ? { success: true } : { id: "fb-1", status: "SUBMITTED" }
    );
  });
}

function sent(fetch: ReturnType<typeof fireblocks>) {
  return fetch.mock.calls.map(([url, init]) => [String(url), required(init).method]);
}

aroundEach((runTest) => runInClusterScope({ projectId: "prj_1", environment: "sandbox" }, runTest));
afterEach(() => vi.restoreAllMocks());

describe("admittedTransferProposer", () => {
  it("refuses a change of provider before preparing or submitting", async () => {
    const fetch = fireblocks(detail);
    const proposer = admittedTransferProposer(
      { prepare: async () => access, propose: async () => access },
      async () => admitted,
      { ...context, provider: "privy" }
    );
    await expect(proposer.prepare({ token: "SOL", native: true, amount: "1" })).rejects.toThrow(
      "Transfer provider changed"
    );
    await expect(proposer.propose(request)).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses before any provider request when the waist's live decision refuses", async () => {
    const fetch = fireblocks(detail);
    const proposer = admittedTransferProposer(
      { prepare: async () => access, propose: async () => access },
      async () => refused,
      context
    );
    await expect(proposer.propose(request)).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses before any provider request when the live Connection no longer matches the intent", async () => {
    const fetch = fireblocks(detail);
    const proposer = admittedTransferProposer(
      {
        prepare: async () => access,
        propose: async () => ({ ...access, accountFingerprint: "another-account" }),
      },
      async () => admitted,
      context
    );
    await expect(proposer.propose(request)).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses before any provider request when the live credential cannot be used", async () => {
    const fetch = fireblocks(detail);
    const proposer = admittedTransferProposer(
      {
        prepare: async () => access,
        // No Safe Proxy to send through.
        propose: async () => ({
          ...access,
          route: { ...access.route, env: { ...env, SDP_SAFE_PROXY_PORT: undefined } },
        }),
      },
      async () => admitted,
      context
    );
    await expect(proposer.propose(request)).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decides admission once per proposal and POSTs exactly once with the SDP id as externalTxId", async () => {
    const fetch = fireblocks(detail);
    const decide = vi.fn(async () => admitted);
    const loadPrepare = vi.fn(async () => access);
    const loadPropose = vi.fn(async () => access);
    const proposer = admittedTransferProposer(
      { prepare: loadPrepare, propose: loadPropose },
      decide,
      context
    );
    await expect(proposer.propose(request)).resolves.toEqual({
      phase: "pending",
      providerId: "fb-1",
      providerStatus: "SUBMITTED",
      providerSubStatus: null,
    });
    expect(decide).toHaveBeenCalledTimes(1);
    // Proposing reads the credential fresh; nothing captured at prepare time is submitted.
    expect(loadPropose).toHaveBeenCalledTimes(1);
    expect(loadPrepare).not.toHaveBeenCalled();
    expect(sent(fetch)).toEqual([[`${FIREBLOCKS_API}/v1/transactions`, "POST"]]);
    const init = required(required(fetch.mock.calls[0])[1]);
    const headers = new Headers(init.headers);
    expect(headers.get("sdp-credential-ref")).toBe(CREDENTIAL_REF);
    // A retried create carries the same key, so Fireblocks answers it with the first transfer.
    expect(headers.get("Idempotency-Key")).toBe("xfr_1");
    expect(JSON.parse(String(init.body))).toEqual({
      operation: "TRANSFER",
      externalTxId: "xfr_1",
      assetId: "SOL_TEST",
      source: { type: "VAULT_ACCOUNT", id: "0" },
      destination: { type: "ONE_TIME_ADDRESS", oneTimeAddress: { address: DESTINATION } },
      amount: "0.01",
      treatAsGrossAmount: false,
      note: "SDP xfr_1: rent",
    });
  });

  it.each([
    [".5", "0.5"],
    ["5.", "5"],
    [`${"0".repeat(120)}27.1250`, "27.125"],
    ["18446744073.709551615", "18446744073.709551615"],
  ])("sends the exact Fireblocks amount %s as %s", async (amount, expected) => {
    const fetch = fireblocks(detail);
    const proposer = admittedTransferProposer(
      { prepare: async () => access, propose: async () => access },
      async () => admitted,
      context
    );
    const prepared = await proposer.prepare({ token: "SOL", amount, native: true });
    await proposer.propose({ ...request, intent: prepared.intent, amount });
    expect(fetch).toHaveBeenCalledTimes(1);
    const init = required(required(fetch.mock.calls[0])[1]);
    expect(JSON.parse(String(init.body))).toMatchObject({ amount: expected });
  });

  it("prepares without deciding admission or sending anything", async () => {
    const fetch = fireblocks(detail);
    const decide = vi.fn(async () => admitted);
    const proposer = admittedTransferProposer(
      { prepare: async () => access, propose: async () => access },
      decide,
      context
    );
    const prepared = await proposer.prepare({ token: "SOL", amount: "0.01", native: true });
    expect(decide).not.toHaveBeenCalled();
    // Native SOL needs no asset catalogue, so preparing makes no provider request at all.
    expect(fetch).not.toHaveBeenCalled();
    expect(prepared.intent).toEqual(intent);
  });

  it("prepares USDC as the asset Fireblocks lists for its mint, read once per credential version", async () => {
    const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      fromProvider([
        {
          id: "USDC_SOL_TEST",
          type: "SOL_ASSET",
          nativeAsset: "SOL_TEST",
          issuerAddress: usdc,
          decimals: 6,
        },
      ])
    );
    const connection = { publicKey: SOURCE, connectionId: "cconn_usdc" };
    const prepare = (credentialVersion: number) =>
      admittedTransferProposer(
        {
          prepare: async () => fireblocksProposalAccess({ ...connection, credentialVersion }),
          propose: async () => access,
        },
        async () => admitted,
        context
      ).prepare({ token: usdc, amount: "0.000001", native: false });

    for (const credentialVersion of [1, 1, 2])
      expect((await prepare(credentialVersion)).intent).toEqual({
        ...intent,
        connectionId: "cconn_usdc",
        assetId: "USDC_SOL_TEST",
      });
    expect(sent(fetch)).toEqual([
      [`${FIREBLOCKS_API}/v1/supported_assets`, "GET"],
      [`${FIREBLOCKS_API}/v1/supported_assets`, "GET"],
    ]);
  });

  it("refuses to prepare when the Connection's wallet is not the wallet the payment names", async () => {
    const fetch = fireblocks(detail);
    const { address: otherWallet } = await generateKeyPairSigner();
    const proposer = admittedTransferProposer(
      { prepare: async () => ({ ...access, publicKey: otherWallet }), propose: async () => access },
      async () => admitted,
      context
    );
    await expect(
      proposer.prepare({ token: "SOL", amount: "0.01", native: true })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "Fireblocks source wallet changed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives recovery only a reader: it can GET a proposal but never create one", async () => {
    const fetch = fireblocks(detail);
    const reader = proposalReader(async () => access, intent);
    expect(Object.keys(reader)).toEqual(["read"]);
    await expect(reader.read(request.externalId)).resolves.toEqual({
      phase: "pending",
      providerId: "provider-transaction",
      providerStatus: "PENDING_SIGNATURE",
      providerSubStatus: null,
    });
    expect(sent(fetch)).toEqual([
      [`${FIREBLOCKS_API}/v1/transactions/external_tx_id/xfr_1`, "GET"],
    ]);
  });
});

describe("proposalRecovery", () => {
  it("separates admission from read and cancellation without exposing a submission method", async () => {
    const fetch = fireblocks(detail);
    const admit = vi.fn(async () => {});
    const loadAccess = vi.fn(async () => access);
    const recovery = proposalRecovery(loadAccess, intent, admit);
    expect(Object.keys(recovery).sort()).toEqual(["admit", "cancel", "prepare", "read"]);
    expect(admit).not.toHaveBeenCalled();
    expect(loadAccess).not.toHaveBeenCalled();
    await recovery.admit();
    expect(admit).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(loadAccess).not.toHaveBeenCalled();
    await recovery.read(request.externalId);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resolves and verifies the external id before cancelling with retained tenant credentials", async () => {
    const fetch = fireblocks(detail);
    const admit = vi.fn(async () => {
      throw new Error("principal revoked");
    });
    const recovery = proposalRecovery(async () => access, intent, admit);
    await expect(recovery.admit()).rejects.toThrow("principal revoked");
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(true);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(sent(fetch)).toEqual([
      [`${FIREBLOCKS_API}/v1/transactions/external_tx_id/${request.externalId}`, "GET"],
      [`${FIREBLOCKS_API}/v1/transactions/${detail.id}/cancel`, "POST"],
    ]);
    for (const [, init] of fetch.mock.calls)
      expect(new Headers(required(init).headers).get("sdp-credential-ref")).toBe(CREDENTIAL_REF);
  });

  it("resolves access only through prepare: a claimed cancellation reuses it without setup I/O", async () => {
    const fetch = fireblocks(detail);
    const loadAccess = vi.fn(async () => access);
    const recovery = proposalRecovery(loadAccess, intent, async () => {});
    const prepared = await recovery.prepare();
    expect(prepared).toEqual(access);
    expect(loadAccess).toHaveBeenCalledTimes(1);
    await expect(recovery.cancel(request.externalId, prepared)).resolves.toBe(true);
    expect(loadAccess).toHaveBeenCalledTimes(1);
    expect(sent(fetch)).toEqual([
      [`${FIREBLOCKS_API}/v1/transactions/external_tx_id/${request.externalId}`, "GET"],
      [`${FIREBLOCKS_API}/v1/transactions/${detail.id}/cancel`, "POST"],
    ]);
  });

  it("rechecks provider progress across the durable claim before cancelling", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(fromProvider(detail))
      .mockResolvedValueOnce(fromProvider({ ...detail, status: "COMPLETED" }));
    const loadAccess = vi.fn(async () => access);
    const recovery = proposalRecovery(loadAccess, intent, async () => {});
    expect(required(await recovery.read(request.externalId)).phase).toBe("pending");
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(false);
    expect(loadAccess).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual(["GET", "GET"]);
  });

  it("never cancels a transaction other than the recorded transfer, answering a 409 conflict", async () => {
    const fetch = fireblocks({ ...detail, source: { type: "VAULT_ACCOUNT", id: "another-vault" } });
    const recovery = proposalRecovery(
      async () => access,
      intent,
      async () => {}
    );
    await expect(recovery.cancel(request.externalId, access)).rejects.toEqual(
      expect.objectContaining({
        code: "CONFLICT",
        details: { provider: "fireblocks", operation: "transfer.read", reason: "other_request" },
      })
    );
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual(["GET"]);
  });

  it("sends no cancellation for a transfer already past pending", async () => {
    const fetch = fireblocks({ ...detail, status: "BROADCASTING" });
    const recovery = proposalRecovery(
      async () => access,
      intent,
      async () => {}
    );
    expect(required(await recovery.read(request.externalId)).phase).toBe("executing");
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(false);
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual(["GET", "GET"]);
  });

  it("re-reads the bound transaction before retrying a negative cancellation acknowledgment", async () => {
    let cancellationAttempts = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method !== "POST") return fromProvider(detail);
      cancellationAttempts += 1;
      return fromProvider({ success: cancellationAttempts > 1 });
    });
    const recovery = proposalRecovery(
      async () => access,
      intent,
      async () => {}
    );
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(false);
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(true);
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual([
      "GET",
      "POST",
      "GET",
      "POST",
    ]);
  });

  it("does not cancel an external id missing from the provider", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => fromProvider({}, { status: 404 }));
    const recovery = proposalRecovery(
      async () => access,
      intent,
      async () => {}
    );
    await expect(recovery.cancel(request.externalId, access)).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports an unanswered cancellation as possibly executed, without retrying it", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") throw new Error("connection lost after acceptance");
      return fromProvider(detail);
    });
    const recovery = proposalRecovery(
      async () => access,
      intent,
      async () => {}
    );
    await expect(recovery.cancel(request.externalId, access)).rejects.toMatchObject({
      kind: "no_answer",
      outcome: "unknown",
    });
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual(["GET", "POST"]);
  });
});

describe("proposalCanceller", () => {
  it("leaves provider POST failures untagged: they may have been accepted", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") throw new Error("connection lost after acceptance");
      return fromProvider(detail);
    });
    const canceller = proposalCanceller(async () => access, intent);
    await expect(canceller.cancel(detail.id, access)).rejects.toMatchObject({
      kind: "no_answer",
      outcome: "unknown",
    });
    expect(fetch.mock.calls.map(([, init]) => required(init).method)).toEqual(["POST"]);
  });

  it("reuses access resolved by prepare, so only the POST runs after the caller's claim", async () => {
    const fetch = fireblocks(detail);
    const loadAccess = vi.fn(async () => access);
    const canceller = proposalCanceller(loadAccess, intent);
    expect(await canceller.prepare()).toEqual(access);
    expect(loadAccess).toHaveBeenCalledTimes(1);
    await expect(canceller.cancel(detail.id, access)).resolves.toBe(true);
    expect(loadAccess).toHaveBeenCalledTimes(1);
    expect(sent(fetch)).toEqual([
      [`${FIREBLOCKS_API}/v1/transactions/${detail.id}/cancel`, "POST"],
    ]);
  });

  it("surfaces prepare failures untagged: nothing was claimed and nothing was sent", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const canceller = proposalCanceller(async () => {
      throw new Error("KMS unavailable");
    }, intent);
    await expect(canceller.prepare()).rejects.toThrow("KMS unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });
});

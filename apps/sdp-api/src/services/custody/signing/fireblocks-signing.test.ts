import { generateKeyPairSync } from "node:crypto";
import { ProviderCallError } from "@sdp/custody/outcome";
import { SigningError } from "@sdp/custody/signing";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { FIREBLOCKS_BROADCAST_STATUSES } from "@sdp/types/fireblocks";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  AccountRole,
  appendTransactionMessageInstruction,
  assertIsTransactionPartialSigner,
  assertIsTransactionWithinSizeLimit,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  type SignatureBytes,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Transaction,
} from "@solana/kit";
import { afterEach, aroundEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksSigningProposalRow } from "@/db/repositories/fireblocks-signing-proposal";
import { AppError, custodyPolicyRefusalMessage } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { VENDOR_CALL_EVENT } from "@/runtime/vendor-calls";
import { cancelFireblocksSigningProposal } from "@/services/custody/fireblocks-proposal-reconciliation";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { custodySigningTimeoutMs } from "@/services/custody/signing/signing-timeout";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedTestFireblocksConnection } from "@/test/helpers/custody-connections";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";

const ORGANIZATION_ID = "org_fireblocks_signing";
const PROJECT_ID = "prj_fireblocks_signing";
const USER_ID = "usr_fireblocks_signing";
const BYOK_WALLET_ID = "cwlt_fireblocks_signing_byok";
const MANAGED_WALLET_ID = "cwlt_fireblocks_signing_managed";
const TENANT_API_KEY = "tenant-fireblocks-key";
const MANAGED_API_KEY = "managed-fireblocks-key";
const API_SECRET_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const WALLET_KEYS = await generateKeyPair();
const WALLET = await getAddressFromPublicKey(WALLET_KEYS.publicKey);
const OTHER_KEYS = await generateKeyPair();
const CREATE = "POST /v1/transactions";
const READ = "GET /v1/transactions/proposal-1";
const CANCEL = "POST /v1/transactions/proposal-1/cancel";
const testEnv: Env = { ...env, CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 29).toString("base64") };

let providerFetch: ReturnType<typeof stubProviderFetch>;

aroundEach((runTest) => inSandboxScope(runTest));

beforeEach(async () => {
  await seedTestDatabase(env);
  const db = getDb(testEnv);
  await db.execute(
    `INSERT INTO organizations (id, name, slug, tier, status, settings)
     VALUES (?, 'Fireblocks signing', 'fireblocks-signing', 'enterprise', 'active', ?)`,
    [ORGANIZATION_ID, JSON.stringify({ providerOverrides: { custody: { fireblocks: true } } })]
  );
  await db.execute(
    `INSERT INTO users (id, email, email_verified, status)
     VALUES (?, 'fireblocks-signing@example.com', 1, 'active')`,
    [USER_ID]
  );
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  providerFetch = stubProviderFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("signing a BYOK Fireblocks wallet at the custody waist", () => {
  const credentialId = "pcred_fireblocks_signing";

  beforeEach(async () => {
    await seedTestFireblocksConnection(testEnv, {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      connectionId: "cconn_fireblocks_signing",
      credentialId,
      createdBy: USER_ID,
      apiKey: TENANT_API_KEY,
      apiSecretPem: API_SECRET_PEM,
      wallet: { id: BYOK_WALLET_ID, vaultAccountId: "42", publicKey: WALLET, purpose: "transfer" },
    });
  });

  it("records the proposal, creates it once under the record's id and returns the wallet's signature once Fireblocks signs", async () => {
    const transaction = await sponsoredTransaction("signed");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    const atCreate = deferred<FireblocksSigningProposalRow[]>();
    providerFetch
      .mockImplementationOnce(async () => {
        atCreate.resolve(await recordedProposals(BYOK_WALLET_ID));
        return fireblocksAnswer("PENDING_AUTHORIZATION", {});
      })
      .mockResolvedValueOnce(fireblocksAnswer("SIGNED", signedMessage(signature)));
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).resolves.toEqual([{ [WALLET]: signature }]);
    const proposal = await onlyProposal();
    expect((await atCreate.promise).map((row) => [row.id, row.state.providerPhase])).toEqual([
      [proposal.id, "submitting"],
    ]);
    expect(proposal.state).toMatchObject({
      providerPhase: "signed",
      providerStatus: "SIGNED",
      providerTransactionId: "proposal-1",
      authorizationState: "authorized",
    });
    expect(sentRequests()).toEqual([CREATE, READ]);
    const create = new Request(...required(providerFetch.mock.calls[0]));
    expect(create.headers.get("x-api-key")).toBe(TENANT_API_KEY);
    expect(await create.json()).toEqual({
      operation: "PROGRAM_CALL",
      externalTxId: proposal.id,
      assetId: "SOL_TEST",
      source: { type: "VAULT_ACCOUNT", id: "42" },
      extraParameters: {
        programCallData: getBase64EncodedWireTransaction(transaction),
        signOnly: true,
        useDurableNonce: false,
      },
    });
  });

  const UNSTARTED: [string, (caller: AbortController) => Promise<void>][] = [
    [
      "the proposal cannot be recorded",
      async () => {
        vi.spyOn(FireblocksProposalsRepository.prototype, "create").mockRejectedValueOnce(
          new Error("database unavailable")
        );
      },
    ],
    [
      "admission refuses the signature",
      async () => {
        await getDb(testEnv).execute(
          "UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
          [credentialId]
        );
      },
    ],
    [
      "the caller already stopped waiting",
      async (caller) => {
        caller.abort(new Error("the caller stopped waiting"));
      },
    ],
  ];

  it.each(UNSTARTED)("records and sends nothing when %s", async (_case, arrange) => {
    const caller = new AbortController();
    const transaction = await sponsoredTransaction("unstarted");
    const signer = await byokSigner();
    await arrange(caller);

    await expect(
      signer.signTransactions([transaction], { abortSignal: caller.signal })
    ).rejects.toThrow();
    // The answer may come before work it no longer waits on: give that work time to show.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await recordedProposals(BYOK_WALLET_ID)).toEqual([]);
  });

  const EXITS: [string, (caller: AbortController) => void][] = [
    [
      "the caller stops waiting",
      (caller) => {
        providerFetch
          .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
          .mockImplementationOnce(async () => {
            caller.abort(new Error("the caller stopped waiting"));
            return fireblocksAnswer("PENDING_AUTHORIZATION", {});
          });
      },
    ],
    [
      "a read fails at Fireblocks",
      () => {
        providerFetch
          .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
          .mockResolvedValueOnce(Response.json({}, { status: 503 }));
      },
    ],
    [
      "recording a status fails",
      () => {
        vi.spyOn(FireblocksProposalsRepository.prototype, "observe").mockRejectedValueOnce(
          new Error("database unavailable")
        );
        providerFetch.mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}));
      },
    ],
  ];

  it.each(EXITS)(
    "requests and records the proposal's cancellation when %s",
    async (_exit, arrange) => {
      const caller = new AbortController();
      arrange(caller);
      providerFetch.mockResolvedValueOnce(Response.json({ success: true }));
      const transaction = await sponsoredTransaction("withdrawn");
      const signer = await byokSigner();

      const run = await onFakedClock(() =>
        signer.signTransactions([transaction], { abortSignal: caller.signal })
      );

      await expect(run.signing).rejects.toThrow();
      // A caller that stopped waiting is answered at once; the withdrawal finishes after.
      const proposal = await proposalOnce(
        (row) => row.state.authorizationState === "cancel_acknowledged"
      );
      expect(sentRequests().at(-1)).toBe(CANCEL);
      expect(proposal.state).toMatchObject({
        providerTransactionId: "proposal-1",
        authorizationState: "cancel_acknowledged",
      });
    }
  );

  // A sign-only request on another vault: an answer about another request.
  const OTHER_VAULT = { source: { type: "VAULT_ACCOUNT", id: "7" } };

  it.each([
    ["the lookup names it", { id: "proposal-1" }, [CANCEL], "cancel_acknowledged"],
    ["the lookup names another proposal", { id: "proposal-2" }, [], "cancel_ambiguous"],
    ["the lookup is about another request too", OTHER_VAULT, [], "cancel_ambiguous"],
  ] as const)(
    "after a read answered about another request, cancels the proposal only when its external id still names it: %s",
    async (_case, lookup, cancels, authorizationState) => {
      providerFetch
        .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
        .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", OTHER_VAULT));
      answerLookup("PENDING_AUTHORIZATION", lookup);
      providerFetch.mockResolvedValueOnce(Response.json({ success: true }));
      const transaction = await sponsoredTransaction("reverified");
      const signer = await byokSigner();

      const run = await onFakedClock(() => signer.signTransactions([transaction]));

      await expect(run.signing).rejects.toMatchObject({ kind: "conflict" });
      const proposal = await onlyProposal();
      expect(sentRequests()).toEqual([
        CREATE,
        READ,
        `GET /v1/transactions/external_tx_id/${proposal.id}`,
        ...cancels,
      ]);
      expect(proposal.state.authorizationState).toBe(authorizationState);
    }
  );

  it("records a proposal its external id finds executing as read and stopped, claiming no cancellation", async () => {
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", OTHER_VAULT));
    // Not a status a cancellation is known to stop: the provider is executing it.
    answerLookup("SOME_FUTURE_STATUS", {});
    const transaction = await sponsoredTransaction("executing at lookup");
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toMatchObject({ kind: "conflict" });
    const proposal = await onlyProposal();
    expect(sentRequests()).toEqual([
      CREATE,
      READ,
      `GET /v1/transactions/external_tx_id/${proposal.id}`,
    ]);
    expect(proposal.state).toMatchObject({
      providerPhase: "executing",
      providerTransactionId: "proposal-1",
      providerStatus: "SOME_FUTURE_STATUS",
      authorizationState: "refused",
      cancelAttempt: 0,
    });
  });

  it("answers the signing timeout within the signing bound, with the proposal's cancellation already requested", async () => {
    holdUntilCancelled("PENDING_AUTHORIZATION");
    const transaction = await sponsoredTransaction("unapproved");
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toBeInstanceOf(SigningError);
    await expect(run.signing).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(run.elapsedMs).toBeLessThan(custodySigningTimeoutMs(testEnv));
    // Read until the wait ended, then withdrawn before the caller was answered.
    expect(run.sentWhenSettled[0]).toBe(CREATE);
    expect(new Set(run.sentWhenSettled.slice(1, -1))).toEqual(new Set([READ]));
    expect(run.sentWhenSettled.at(-1)).toBe(CANCEL);
    expect((await onlyProposal()).state.authorizationState).toBe("cancel_acknowledged");
  });

  it("looks up a create that got no answer by its external id and cancels it, never sending it again", async () => {
    providerFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    answerLookup("PENDING_AUTHORIZATION", {});
    providerFetch.mockResolvedValueOnce(Response.json({ success: true }));
    const signer = await byokSigner();

    await expect(
      signer.signTransactions([await sponsoredTransaction("unanswered")])
    ).rejects.toBeInstanceOf(ProviderCallError);

    const proposal = await onlyProposal();
    expect(sentRequests()).toEqual([
      CREATE,
      `GET /v1/transactions/external_tx_id/${proposal.id}`,
      CANCEL,
    ]);
    expect(proposal.state).toMatchObject({
      providerPhase: "pending",
      providerTransactionId: "proposal-1",
      providerStatus: "PENDING_AUTHORIZATION",
      authorizationState: "cancel_acknowledged",
    });
  });

  const STOPPED_OPEN = { providerPhase: "submitting", authorizationState: "refused" } as const;

  // A null create status is a create that got no answer at all.
  it.each([
    ["Fireblocks refused the create and holds none", 400, 404, { providerPhase: "not_sent" }],
    ["the create failed at Fireblocks and it holds none", 503, 404, STOPPED_OPEN],
    ["the create got no answer and Fireblocks holds none", null, 404, STOPPED_OPEN],
    ["the create got no answer and the lookup failed", null, 503, STOPPED_OPEN],
  ] as const)(
    "cancels nothing, and closes the proposal only when Fireblocks refused it: %s",
    async (_case, createStatus, lookupStatus, expected) => {
      if (createStatus === null) providerFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
      else providerFetch.mockResolvedValueOnce(Response.json({}, { status: createStatus }));
      providerFetch.mockResolvedValueOnce(Response.json({}, { status: lookupStatus }));
      const signer = await byokSigner();

      await expect(
        signer.signTransactions([await sponsoredTransaction("not held")])
      ).rejects.toBeInstanceOf(ProviderCallError);

      const proposal = await onlyProposal();
      expect(sentRequests()).toEqual([
        CREATE,
        `GET /v1/transactions/external_tx_id/${proposal.id}`,
      ]);
      expect(proposal.state).toMatchObject(expected);
    }
  );

  it("records a signature the lookup finds after an unanswered create as withheld, and cancels nothing", async () => {
    const transaction = await sponsoredTransaction("found signed");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    providerFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    answerLookup("SIGNED", signedMessage(signature));
    const signer = await byokSigner();

    await expect(signer.signTransactions([transaction])).rejects.toBeInstanceOf(ProviderCallError);

    const proposal = await onlyProposal();
    expect(sentRequests()).toEqual([CREATE, `GET /v1/transactions/external_tx_id/${proposal.id}`]);
    expect(proposal.state).toMatchObject({
      providerPhase: "signed",
      providerTransactionId: "proposal-1",
      authorizationState: "refused",
    });
  });

  it("records a signature whose first recording failed as withheld, and cancels nothing", async () => {
    vi.spyOn(FireblocksProposalsRepository.prototype, "observe").mockRejectedValueOnce(
      new Error("database unavailable")
    );
    const transaction = await sponsoredTransaction("signed, unrecorded");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    providerFetch.mockResolvedValueOnce(fireblocksAnswer("SIGNED", signedMessage(signature)));
    const signer = await byokSigner();

    await expect(signer.signTransactions([transaction])).rejects.toThrow("database unavailable");

    expect(sentRequests()).toEqual([CREATE]);
    expect((await onlyProposal()).state).toMatchObject({
      providerPhase: "signed",
      providerTransactionId: "proposal-1",
      providerStatus: "SIGNED",
      authorizationState: "refused",
    });
  });

  it("answers with the error that ended the wait even when the deadline passes during the withdrawal", async () => {
    vi.spyOn(FireblocksProposalsRepository.prototype, "observe").mockRejectedValueOnce(
      new Error("database unavailable")
    );
    const cancelAnswer = deferred<Response>();
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockImplementationOnce(() => cancelAnswer.promise);
    const transaction = await sponsoredTransaction("late failure");
    const signer = await byokSigner();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const answered = expect(signer.signTransactions([transaction])).rejects.toThrow(
      "database unavailable"
    );
    await realIo(() => sentRequests().includes(CANCEL), 5_000);
    // Past the wait's deadline, short of the signing bound, while the cancellation is in flight.
    await vi.advanceTimersByTimeAsync(custodySigningTimeoutMs(testEnv) - 1_000);
    cancelAnswer.resolve(Response.json({ success: true }));

    await answered;
  });

  it("withholds a signature Fireblocks returns after the proposal was cancelled in SDP", async () => {
    const transaction = await sponsoredTransaction("stopped");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockImplementationOnce(async () => {
        const proposal = await onlyProposal();
        await proposalsRepository().requestCancellation(proposal.id, "operator_cancelled");
        return fireblocksAnswer("SIGNED", signedMessage(signature));
      });
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toBeInstanceOf(SigningError);
    expect(run.sentWhenSettled).toEqual([CREATE, READ]);
  });

  it("records a signature as withheld when the caller stopped waiting before its status was recorded", async () => {
    const caller = new AbortController();
    const transaction = await sponsoredTransaction("signed after stop");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    providerFetch.mockResolvedValueOnce(fireblocksAnswer("SIGNED", signedMessage(signature)));
    const signer = await byokSigner();
    // The caller stops once the create's answer is in hand, before its status is recorded.
    const createAnswered = z.object({
      event: z.literal(VENDOR_CALL_EVENT),
      operation: z.literal("proposal.create"),
    });
    vi.spyOn(getLogger(), "info").mockImplementation((payload: unknown) => {
      if (createAnswered.safeParse(payload).success) caller.abort(new Error("the caller stopped"));
    });

    await expect(
      signer.signTransactions([transaction], { abortSignal: caller.signal })
    ).rejects.toThrow("the caller stopped");

    const proposal = await proposalOnce((row) => row.state.providerPhase === "signed");
    expect(sentRequests()).toEqual([CREATE]);
    expect(proposal.state).toMatchObject({
      providerPhase: "signed",
      providerStatus: "SIGNED",
      authorizationState: "refused",
    });
  });

  it("records a signature as withheld when the caller stops waiting while its status is being recorded", async () => {
    const caller = new AbortController();
    const transaction = await sponsoredTransaction("signed during record");
    const signature = await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes);
    providerFetch.mockResolvedValueOnce(fireblocksAnswer("SIGNED", signedMessage(signature)));
    const recorded = deferred<boolean>();
    vi.spyOn(FireblocksProposalsRepository.prototype, "observe").mockImplementationOnce(
      async (...status) => {
        const authorized = await proposalsRepository().observe(...status);
        caller.abort(new Error("the caller stopped"));
        recorded.resolve(authorized);
        return authorized;
      }
    );
    const signer = await byokSigner();

    await expect(
      signer.signTransactions([transaction], { abortSignal: caller.signal })
    ).rejects.toThrow("the caller stopped");

    await expect(recorded.promise).resolves.toBe(true);
    const proposal = await proposalOnce((row) => row.state.authorizationState === "refused");
    expect(proposal.state).toMatchObject({
      providerPhase: "signed",
      providerStatus: "SIGNED",
      authorizationState: "refused",
      refusal: { reason: "request_ended" },
    });
  });

  it("withholds a signature recorded elsewhere while the withdrawal's cancellation is in flight", async () => {
    const caller = new AbortController();
    const recorded = deferred<void>();
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockImplementationOnce(async () => {
        caller.abort(new Error("the caller stopped"));
        return fireblocksAnswer("PENDING_AUTHORIZATION", {});
      })
      .mockImplementationOnce(async () => {
        // A status refresh outside the request records the signature before the cancel answers.
        await proposalsRepository().observe((await onlyProposal()).id, {
          providerId: "proposal-1",
          phase: "signed",
          providerStatus: "SIGNED",
        });
        recorded.resolve();
        return Response.json({ success: true });
      });
    const transaction = await sponsoredTransaction("signed during withdrawal");
    const signer = await byokSigner();

    const run = await onFakedClock(() =>
      signer.signTransactions([transaction], { abortSignal: caller.signal })
    );

    await expect(run.signing).rejects.toThrow("the caller stopped");
    await recorded.promise;
    expect(sentRequests()).toEqual([CREATE, READ, CANCEL]);
    expect((await onlyProposal()).state).toMatchObject({
      providerPhase: "signed",
      providerStatus: "SIGNED",
      authorizationState: "cancel_requested",
    });
  });

  it("sends one cancellation when reconciliation runs while the withdrawal's is in flight", async () => {
    const reconciled = deferred<{ attempted: boolean; acknowledged: boolean }>();
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockImplementationOnce(async () => {
        const proposal = await onlyProposal();
        reconciled.resolve(
          cancelFireblocksSigningProposal(testEnv, proposalsRepository(), proposal)
        );
        await reconciled.promise;
        return Response.json({ success: true });
      });
    const transaction = await sponsoredTransaction("reconciled during withdrawal");
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toBeInstanceOf(ProviderCallError);
    await expect(reconciled.promise).resolves.toEqual({ attempted: false, acknowledged: false });
    expect(run.sentWhenSettled).toEqual([CREATE, READ, CANCEL]);
    expect((await onlyProposal()).state).toMatchObject({
      authorizationState: "cancel_acknowledged",
      cancelAttempt: 1,
    });
  });

  it("sends no cancellation of its own for an attempt reconciliation already claimed", async () => {
    providerFetch
      .mockResolvedValueOnce(fireblocksAnswer("PENDING_AUTHORIZATION", {}))
      .mockImplementationOnce(async () => {
        // An operator stops the request and reconciliation claims its cancellation first.
        const { id } = await onlyProposal();
        await proposalsRepository().requestCancellation(id, "operator_cancelled");
        required(await proposalsRepository().claimCancellation(id));
        return Response.json({}, { status: 503 });
      });
    const transaction = await sponsoredTransaction("claimed by reconciliation");
    const signer = await byokSigner();

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toBeInstanceOf(ProviderCallError);
    expect(run.sentWhenSettled).toEqual([CREATE, READ]);
    expect((await onlyProposal()).state).toMatchObject({
      authorizationState: "cancel_requested",
      cancelAttempt: 1,
    });
  });

  const FORGED_SIGNATURES: [
    string,
    (messageBytes: Transaction["messageBytes"]) => Promise<SignatureBytes>,
  ][] = [
    [
      "over other bytes",
      () => signBytes(WALLET_KEYS.privateKey, new TextEncoder().encode("other")),
    ],
    ["by another key", (messageBytes) => signBytes(OTHER_KEYS.privateKey, messageBytes)],
  ];

  it.each(FORGED_SIGNATURES)("refuses a signature %s", async (_forgery, forge) => {
    const transaction = await sponsoredTransaction("forged");
    const forged = signedMessage(await forge(transaction.messageBytes));
    providerFetch.mockResolvedValueOnce(fireblocksAnswer("SIGNED", forged));
    answerLookup("SIGNED", forged);
    const signer = await byokSigner();

    const signing = signer.signTransactions([transaction]);

    await expect(signing).rejects.toBeInstanceOf(ProviderCallError);
    await expect(signing).rejects.toMatchObject({ kind: "invalid_signature" });
  });

  it("answers a policy refusal as 422 CUSTODY_POLICY_REFUSED without Fireblocks' wording, and cancels nothing", async () => {
    const wording = "Transfers from this vault are blocked by the treasury rule";
    providerFetch.mockResolvedValueOnce(
      fireblocksAnswer("BLOCKED", { subStatus: "BLOCKED_BY_POLICY", note: wording })
    );

    const refusal = await refusalOf("blocked by policy");

    assert.instanceOf(refusal, AppError);
    expect(refusal).toMatchObject({
      code: "CUSTODY_POLICY_REFUSED",
      statusCode: 422,
      message: custodyPolicyRefusalMessage("fireblocks"),
    });
    expect(JSON.stringify(refusal.toResponse())).not.toContain(wording);
    expect(sentRequests()).toEqual([CREATE]);
    expect((await onlyProposal()).state.providerPhase).toBe("failed");
  });

  it("answers a block that is not a policy refusal as 400 SIGNING_BLOCKED without naming the provider, and cancels nothing", async () => {
    const wording = "Signing is not enabled for this API user";
    providerFetch.mockResolvedValueOnce(fireblocksAnswer("BLOCKED", { note: wording }));

    const refusal = await refusalOf("blocked");

    assert.instanceOf(refusal, AppError);
    expect(refusal).toMatchObject({ code: "SIGNING_BLOCKED", statusCode: 400 });
    const response = JSON.stringify(refusal.toResponse());
    expect(response).not.toContain(wording);
    expect(response).not.toMatch(/fireblocks/i);
    expect(sentRequests()).toEqual([CREATE]);
    expect((await onlyProposal()).state.providerPhase).toBe("failed");
  });

  it.each([
    ["REJECTED", "failed"],
    ["CANCELLED", "cancelled"],
  ] as const)(
    "answers a %s verdict as an unexpected error, and cancels nothing",
    async (status, phase) => {
      providerFetch.mockResolvedValueOnce(fireblocksAnswer(status, {}));

      const error = await refusalOf("refused");

      expect(error).not.toBeInstanceOf(AppError);
      expect(error).not.toBeInstanceOf(SigningError);
      expect(error).not.toBeInstanceOf(ProviderCallError);
      expect(sentRequests()).toEqual([CREATE]);
      expect((await onlyProposal()).state.providerPhase).toBe(phase);
    }
  );

  it.each([
    ...FIREBLOCKS_BROADCAST_STATUSES.map((status) => ({ status })),
    { status: "SIGNED", txHash: "broadcast-transaction-hash" },
  ])("refuses a sign-only answer that reports a broadcast: %j", async (broadcast) => {
    const transaction = await sponsoredTransaction("broadcast");
    const answer = {
      ...broadcast,
      ...signedMessage(await signBytes(WALLET_KEYS.privateKey, transaction.messageBytes)),
    };
    providerFetch.mockResolvedValueOnce(fireblocksAnswer(broadcast.status, answer));
    answerLookup(broadcast.status, answer);
    const signer = await byokSigner();

    const signing = signer.signTransactions([transaction]);

    await expect(signing).rejects.toBeInstanceOf(ProviderCallError);
    await expect(signing).rejects.toMatchObject({ kind: "conflict" });
  });

  it("creates the proposals of one call one after another", async () => {
    const [first, second] = await Promise.all([
      sponsoredTransaction("first"),
      sponsoredTransaction("second"),
    ]);
    const firstSignature = await signBytes(WALLET_KEYS.privateKey, first.messageBytes);
    const secondSignature = await signBytes(WALLET_KEYS.privateKey, second.messageBytes);
    const firstAnswer = deferred<Response>();
    providerFetch
      .mockImplementationOnce(() => firstAnswer.promise)
      .mockResolvedValueOnce(
        fireblocksAnswer("SIGNED", { id: "proposal-2", ...signedMessage(secondSignature) })
      );
    const signer = await byokSigner();

    const signing = signer.signTransactions([first, second]);
    await realIo(() => providerFetch.mock.calls.length > 0, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentRequests()).toEqual([CREATE]);
    expect(await recordedProposals(BYOK_WALLET_ID)).toHaveLength(1);
    firstAnswer.resolve(fireblocksAnswer("SIGNED", signedMessage(firstSignature)));

    await expect(signing).resolves.toEqual([
      { [WALLET]: firstSignature },
      { [WALLET]: secondSignature },
    ]);
    const createSchema = z.object({ externalTxId: z.string() });
    const externalIds = await Promise.all(
      providerFetch.mock.calls.map(
        async (call) => createSchema.parse(await new Request(...call).json()).externalTxId
      )
    );
    const recorded = (await recordedProposals(BYOK_WALLET_ID)).map((proposal) => proposal.id);
    expect(recorded).toHaveLength(2);
    expect(new Set(externalIds)).toEqual(new Set(recorded));
  });
});

describe("a managed Fireblocks wallet at the custody waist", () => {
  const managedEnv: Env = {
    ...testEnv,
    FIREBLOCKS_API_KEY: MANAGED_API_KEY,
    FIREBLOCKS_API_SECRET: API_SECRET_PEM,
  };

  beforeEach(async () => {
    await seedManagedCustodyWallet(getDb(testEnv), {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      provider: "fireblocks",
      id: MANAGED_WALLET_ID,
      walletId: "fb_42",
      publicKey: WALLET,
      purpose: "transfer",
    });
  });

  it("waits on a sign-only program call without recording it, and cancels it at the deadline", async () => {
    holdUntilCancelled("PENDING_AUTHORIZATION");
    const transaction = await sponsoredTransaction("managed");
    const signer = await managedSigner(managedEnv);
    assertIsTransactionPartialSigner(signer);

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(run.sentWhenSettled[0]).toBe(CREATE);
    expect(run.sentWhenSettled.at(-1)).toBe(CANCEL);
    const create = new Request(...required(providerFetch.mock.calls[0]));
    expect(create.headers.get("x-api-key")).toBe(MANAGED_API_KEY);
    expect(await create.json()).toMatchObject({
      operation: "PROGRAM_CALL",
      source: { type: "VAULT_ACCOUNT", id: "42" },
      extraParameters: {
        programCallData: getBase64EncodedWireTransaction(transaction),
        signOnly: true,
        useDurableNonce: false,
      },
    });
    expect(await recordedProposals(MANAGED_WALLET_ID)).toEqual([]);
  });

  it("leaves a sign-only call the provider is still executing open at the deadline, cancelling nothing", async () => {
    holdUntilCancelled("SOME_FUTURE_STATUS");
    const transaction = await sponsoredTransaction("executing");
    const signer = await managedSigner(managedEnv);
    assertIsTransactionPartialSigner(signer);

    const run = await onFakedClock(() => signer.signTransactions([transaction]));

    await expect(run.signing).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(new Set(sentRequests())).toEqual(new Set([CREATE, READ]));
  });

  it("refuses a signer when the deployment has no Fireblocks credential", async () => {
    await expect(managedSigner(testEnv)).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      message: "Fireblocks is not configured in this environment.",
    });
  });

  function managedSigner(signingEnv: Env) {
    return new CustodyRuntimeTargets(getDb(signingEnv), signingEnv).signer<"recurring_payments">(
      {
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: MANAGED_WALLET_ID,
      },
      "recurring.cancel"
    );
  }
});

/** The custody waist's signer for the BYOK wallet, for an exit, which needs no money principal. */
async function byokSigner() {
  const signer = await new CustodyRuntimeTargets(
    getDb(testEnv),
    testEnv
  ).signer<"recurring_payments">(
    { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID, custodyWalletId: BYOK_WALLET_ID },
    "recurring.cancel"
  );
  assertIsTransactionPartialSigner(signer);
  return signer;
}

/** The error the BYOK signer answers for a transaction Fireblocks does not sign. */
async function refusalOf(memo: string): Promise<Error> {
  const signer = await byokSigner();
  const [outcome] = await Promise.allSettled([
    signer.signTransactions([await sponsoredTransaction(memo)]),
  ]);
  if (outcome.status !== "rejected") throw new Error("The refused transaction was signed");
  if (!(outcome.reason instanceof Error)) throw new Error("The refusal is not an Error");
  return outcome.reason;
}

/** A transaction its fee payer has signed, waiting on the custody wallet's signature. */
async function sponsoredTransaction(memo: string) {
  const sponsor = await generateKeyPairSigner();
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(sponsor.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n },
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [{ address: WALLET, role: AccountRole.READONLY_SIGNER }],
            data: new TextEncoder().encode(memo),
          },
          message
        )
    )
  );
  assertIsTransactionWithinSizeLimit(transaction);
  return partiallySignTransaction([sponsor.keyPair], transaction);
}

function proposalsRepository() {
  return new FireblocksProposalsRepository(getDb(testEnv), {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
  });
}

function recordedProposals(custodyWalletId: string) {
  return proposalsRepository().list(custodyWalletId, 0);
}

async function onlyProposal() {
  const proposals = await recordedProposals(BYOK_WALLET_ID);
  expect(proposals).toHaveLength(1);
  return required(proposals[0]);
}

/** The BYOK wallet's proposal once `settled` holds for it, or after five seconds. */
async function proposalOnce(settled: (proposal: FireblocksSigningProposalRow) => boolean) {
  const until = performance.now() + 5_000;
  for (;;) {
    const proposal = await onlyProposal();
    if (settled(proposal) || performance.now() > until) return proposal;
    await nextTurn();
  }
}

/** Fireblocks' answer about the sign-only request on vault 42. */
function fireblocksAnswer(status: string, fields: Record<string, unknown>): Response {
  return Response.json({
    id: "proposal-1",
    status,
    operation: "PROGRAM_CALL",
    assetId: "SOL_TEST",
    source: { type: "VAULT_ACCOUNT", id: "42" },
    ...fields,
  });
}

function signedMessage(signature: SignatureBytes) {
  return { signedMessages: [{ signature: { fullSig: Buffer.from(signature).toString("hex") } }] };
}

/** Answers the next request, a lookup by external id, with what Fireblocks holds under that id. */
function answerLookup(status: string, fields: Record<string, unknown>): void {
  providerFetch.mockImplementationOnce(async (input, init) => {
    const externalTxId = required(new URL(new Request(input, init).url).pathname.split("/").at(-1));
    return fireblocksAnswer(status, { ...fields, externalTxId });
  });
}

/** Fireblocks keeping the proposal at `status` however often it is read, until it is cancelled. */
function holdUntilCancelled(status: string): void {
  providerFetch.mockImplementation(async (input, init) => {
    const sent = new Request(input, init);
    const line = `${sent.method} ${new URL(sent.url).pathname}`;
    switch (line) {
      case CREATE:
      case READ:
        return fireblocksAnswer(status, {});
      case CANCEL:
        return Response.json({ success: true });
      default:
        throw new Error(`unexpected provider request: ${line}`);
    }
  });
}

/** Each request sent to Fireblocks so far, as its method and path. */
function sentRequests(): string[] {
  return providerFetch.mock.calls.map((call) => {
    const request = new Request(...call);
    return `${request.method} ${new URL(request.url).pathname}`;
  });
}

/**
 * Runs `work` under a faked clock that moves a second at a time while the signer waits on it and
 * holds while real I/O (the database, request signing) runs, so the code's own timers decide
 * when the answer comes. Once a cancellation is sent the clock holds until the answer, as a
 * withdrawal runs on real I/O alone.
 */
async function onFakedClock<T>(work: () => Promise<T>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const signing = work();
  // What had been sent when `work` settled: empty until then.
  const settledWith: string[][] = [];
  const settle = () => {
    settledWith.push(sentRequests());
  };
  signing.then(settle, settle);
  let elapsedMs = 0;
  while (settledWith.length === 0) {
    const sent = providerFetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    elapsedMs += 1_000;
    await realIo(() => settledWith.length > 0 || providerFetch.mock.calls.length > sent, 250);
    if (sentRequests().includes(CANCEL))
      await realIo(() => settledWith.length > 0, Number.POSITIVE_INFINITY);
  }
  return { signing, sentWhenSettled: required(settledWith[0]), elapsedMs };
}

/** Lets real I/O run without moving the faked clock: until `done` or `budgetMs` of real time. */
async function realIo(done: () => boolean, budgetMs: number): Promise<void> {
  const until = performance.now() + budgetMs;
  while (!done() && performance.now() < until) await nextTurn();
  for (let turn = 0; turn < 5; turn++) await nextTurn();
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

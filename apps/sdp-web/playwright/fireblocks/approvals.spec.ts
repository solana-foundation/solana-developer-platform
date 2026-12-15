import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { expect, test } from "@playwright/test";
import { z } from "zod";
import { FireblocksApprovalController, solLamports } from "./approvals";

test("preserves the SOL fixture limits and compares lamports at full precision", () => {
  expect(solLamports("0.000000001")).toBe(1n);
  expect(solLamports("0.001000000")).toBe(solLamports("0.001"));
  expect(solLamports("9999999999.999999999")).toBe(9_999_999_999_999_999_999n);
  for (const invalid of ["-1", " 1", "01", "1e-9", "0.0000000001", "10000000000"]) {
    expect(() => solLamports(invalid)).toThrow();
  }
});

const api = generateKeyPairSync("rsa", { modulusLength: 2048 });
const approverA = generateKeyPairSync("ed25519");
const approverB = generateKeyPairSync("ed25519");
const actors = new Map([
  [
    "A",
    {
      userId: "actor_a",
      apiKey: api.privateKey,
      approvalKey: approverA.privateKey,
      approvalKeyId: "key_a",
    },
  ],
  [
    "B",
    {
      userId: "actor_b",
      apiKey: api.privateKey,
      approvalKey: approverB.privateKey,
      approvalKeyId: "key_b",
    },
  ],
]);

const intent = {
  externalTxId: "xfr_qa",
  initiatorId: "sdp_editor",
  vaultId: "7",
  destination: "fixture_destination",
  assetId: "SOL",
  amount: "0.001",
};
const transaction = {
  id: "fireblocks_tx",
  externalTxId: intent.externalTxId,
  operation: "TRANSFER",
  assetId: "SOL",
  createdBy: intent.initiatorId,
  source: { type: "VAULT_ACCOUNT", id: intent.vaultId },
  amountInfo: { requestedAmount: "0.0010000" },
  status: "PENDING_AUTHORIZATION",
};
const payload = {
  requestId: "approval_id",
  requestType: "FIXTURE_TRANSFER_APPROVAL",
  expiresAt: Math.floor(Date.now() / 1000) + 600,
  requestData: { transaction: { id: "fireblocks_tx", destination: intent.destination } },
};
const approval = {
  requestPayload: JSON.stringify(payload, null, 2),
  userStatus: "USER_NOT_APPROVED",
  quorumStatus: {
    requestStatus: "PENDING",
    quorum: { type: "SIMPLE", threshold: 2, currentApprovalCount: 0 },
  },
};
const voteBody = z.object({ signature: z.string(), keyId: z.string() });
const jwtClaims = z.object({ sub: z.string(), uri: z.string(), bodyHash: z.string() });

function fixture(
  options: {
    item?: typeof approval;
    workspace?: string;
    tx?: typeof transaction;
    paginate?: boolean;
    keyStatus?: string;
  } = {}
) {
  const posts: { userId: string | null; uri: string; body: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const userId = headers.get("x-api-key");
    const body = typeof init?.body === "string" ? init.body : "";
    const authorization = headers.get("authorization") ?? "";
    const [header, claims, signature] = authorization.replace(/^Bearer /, "").split(".");
    const { uri, bodyHash, sub } = jwtClaims.parse(
      JSON.parse(Buffer.from(claims, "base64url").toString())
    );
    expect(url.origin).toBe("https://api.fireblocks.io");
    expect(uri).toBe(url.pathname + url.search);
    expect(sub).toBe(userId);
    expect(bodyHash).toBe(createHash("sha256").update(body).digest("hex"));
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${claims}`),
        api.publicKey,
        Buffer.from(signature, "base64url")
      )
    ).toBe(true);
    if (init?.method === "POST") {
      expect(headers.get("idempotency-key")).toMatch(/^[a-f0-9]{40}$/);
      posts.push({ userId, uri, body });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/v1/workspace")
      return Response.json({ id: options.workspace ?? "workspace_qa" });
    if (url.pathname === "/v1/transactions/external_tx_id/xfr_qa")
      return Response.json(options.tx ?? transaction);
    if (url.pathname === `/v1/management/api_users/${userId}/approval_keys`) {
      const voter = userId === "actor_a" ? approverA : approverB;
      return Response.json({
        data: [
          {
            id: userId === "actor_a" ? "key_a" : "key_b",
            userId,
            status: options.keyStatus ?? "APPROVAL_API_KEY_STATUS_ENABLED",
            approvalApiPublicKey: {
              algorithm: "EDDSA_ED25519",
              publicKeyPem: voter.publicKey.export({ type: "spki", format: "pem" }),
            },
          },
        ],
      });
    }
    if (url.pathname === "/v1/approvals") {
      if (options.paginate && !url.searchParams.has("pageCursor"))
        return Response.json({
          data: [
            {
              ...approval,
              requestPayload: JSON.stringify({ ...payload, requestType: "ADD_USER" }),
            },
          ],
          next: "next_page",
        });
      return Response.json({ data: [options.item ?? approval] });
    }
    throw new Error(`Unexpected fixture request ${uri}`);
  };
  const controller = new FireblocksApprovalController(
    "https://api.fireblocks.io",
    "workspace_qa",
    {
      requestType: payload.requestType,
      transactionIdPath: ["transaction", "id"],
      destinationPath: ["transaction", "destination"],
    },
    actors,
    fetcher
  );
  return { controller, posts };
}

test("signs the unmodified payload as A and rejects as B using distinct identities", async () => {
  const { controller, posts } = fixture({ paginate: true });
  await controller.verifyApprovers(intent.initiatorId);
  await expect(controller.vote("A", intent, transaction.id, "approve")).resolves.toBe("submitted");
  await expect(controller.vote("B", intent, transaction.id, "reject")).resolves.toBe("submitted");
  expect(posts).toEqual([
    { userId: "actor_a", uri: "/v1/approvals/approval_id/approve", body: expect.any(String) },
    { userId: "actor_b", uri: "/v1/approvals/approval_id/reject", body: "" },
  ]);
  const { keyId, signature } = voteBody.parse(JSON.parse(posts[0].body));
  expect(keyId).toBe("key_a");
  expect(
    verify(
      null,
      Buffer.from(approval.requestPayload),
      approverA.publicKey,
      Buffer.from(signature, "base64url")
    )
  ).toBe(true);
  expect(
    verify(
      null,
      Buffer.from(approval.requestPayload),
      approverB.publicKey,
      Buffer.from(signature, "base64url")
    )
  ).toBe(false);
});

test("does not send another vote when A has already approved", async () => {
  const { controller, posts } = fixture({ item: { ...approval, userStatus: "USER_APPROVED" } });
  await expect(controller.vote("A", intent, transaction.id, "approve")).resolves.toBe(
    "already-approved"
  );
  expect(posts).toEqual([]);
});

for (const { label, options, error } of [
  { label: "different workspace", options: { workspace: "other" }, error: "wrong workspace" },
  {
    label: "different Fireblocks source vault",
    options: { tx: { ...transaction, source: { ...transaction.source, id: "8" } } },
    error: "does not match",
  },
  {
    label: "different transaction in approval request",
    options: {
      item: {
        ...approval,
        requestPayload: JSON.stringify({
          ...payload,
          requestData: { transaction: { id: "other_tx" } },
        }),
      },
    },
    error: "No unexpired pending approval",
  },
  {
    label: "request that has expired",
    options: {
      item: { ...approval, requestPayload: JSON.stringify({ ...payload, expiresAt: 1 }) },
    },
    error: "No unexpired pending approval",
  },
  {
    label: "different destination",
    options: {
      item: {
        ...approval,
        requestPayload: JSON.stringify({
          ...payload,
          requestData: { transaction: { id: transaction.id, destination: "other_address" } },
        }),
      },
    },
    error: "verify the destination",
  },
]) {
  test(`does not vote for a ${label}`, async () => {
    const { controller, posts } = fixture(options);
    await expect(controller.vote("B", intent, transaction.id, "reject")).rejects.toThrow(error);
    expect(posts).toEqual([]);
  });
}

test("refuses duplicate API identities and an Editor acting as a voter", async () => {
  const [first] = actors.values();
  expect(
    () =>
      new FireblocksApprovalController(
        "https://api.fireblocks.io",
        "workspace_qa",
        {
          requestType: payload.requestType,
          transactionIdPath: ["id"],
        },
        new Map([
          ["A", first],
          ["B", first],
        ])
      )
  ).toThrow("distinct Fireblocks API users");
  const { controller } = fixture();
  await expect(controller.verifyApprovers(first.userId)).rejects.toThrow(
    "separate from all QA approvers"
  );
});

test("preflight refuses approval keys still awaiting registration", async () => {
  const { controller, posts } = fixture({
    keyStatus: "APPROVAL_API_KEY_STATUS_PENDING_REGISTRATION",
  });
  await expect(controller.verifyApprovers(intent.initiatorId)).rejects.toThrow(
    "enabled Ed25519 approval key"
  );
  expect(posts).toEqual([]);
});

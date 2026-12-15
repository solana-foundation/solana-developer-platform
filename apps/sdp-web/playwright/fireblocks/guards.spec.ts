import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { GENESIS_HASH_BY_CLUSTER, SOL_MINT } from "@sdp/types/well-known-tokens";
import {
  approvalDeadlineMs,
  claim,
  depositPosition,
  origin,
  paymentGuard,
  requireAction,
  requireSandbox,
  rpcSuccess,
  settings,
  usdc,
  verifyFinalized,
} from "./sandbox-guards";
import { guardSubmissions } from "./submission-guard";

const source = "A".repeat(44);
const destination = "B".repeat(44);
const program = "C".repeat(44);
const nonceAccount = "D".repeat(44);
const config = settings.parse({
  projectId: "prj_test",
  vaultId: "0",
  source,
  payment: { contact: "QA", account: "Recipient", destination },
  earn: { strategyId: "strategy", program },
});
const wallet = "wallet";
const payment = {
  sourceCustodyWalletId: wallet,
  counterpartyAccountId: "contact_account",
  destination,
  amount: "0.001",
  token: SOL_MINT,
};
const url = `${origin}/dashboard/prj_test/wallets`;

test("accepts JSON-RPC results without an error property and rejects mixed or unmatched responses", () => {
  const request = { jsonrpc: "2.0", id: 1 };
  const ok = { ...request, result: GENESIS_HASH_BY_CLUSTER.devnet };
  expect(rpcSuccess.parse(ok).result).toBe(GENESIS_HASH_BY_CLUSTER.devnet);
  expect(rpcSuccess.parse({ ...request, result: null }).result).toBeNull();
  expect(() => rpcSuccess.parse(request)).toThrow();
  expect(() => rpcSuccess.parse({ ...ok, id: 2 })).toThrow();
  expect(() => rpcSuccess.parse({ ...ok, error: { code: -32000 } })).toThrow();
  expect(() => rpcSuccess.parse({ ...request, error: { code: -32000 } })).toThrow();
});

test("compares stored deadlines as UTC instants and rejects unreadable values", () => {
  const expected = approvalDeadlineMs("2026-12-15T15:00:00.123Z");
  expect(approvalDeadlineMs("2026-12-15 15:00:00.123")).toBe(expected);
  expect(approvalDeadlineMs("2026-12-15T08:00:00.123-07:00")).toBe(expected);
  expect(() => approvalDeadlineMs("2026-12-15")).toThrow();
  expect(() => approvalDeadlineMs("invalid")).toThrow();
});

test("requires a local, project-bound devnet sandbox and explicit single-case opt-in", () => {
  const { devnet } = GENESIS_HASH_BY_CLUSTER;
  requireSandbox(config, url, "sandbox", devnet);
  expect(() => requireSandbox(config, url, "production", devnet)).toThrow();
  expect(() => requireSandbox(config, url, "sandbox", "mainnet")).toThrow();
  expect(() => requireSandbox(config, url.replace("3037", "3000"), "sandbox", devnet)).toThrow();
  expect(() =>
    requireSandbox(config, url.replace("prj_test", "prj_other"), "sandbox", devnet)
  ).toThrow();
  expect(() => settings.parse({ ...config, allowMainnetTransfer: true })).toThrow();
  expect(() => settings.parse({ ...config, source: destination })).toThrow();
  expect(() => requireAction("sol", {})).toThrow();
  const env = { FIREBLOCKS_SANDBOX_STEP: "sol", FIREBLOCKS_SANDBOX_RUN: "one" };
  expect(requireAction("sol", env)).toBe("one");
  expect(() => requireAction("deposit", env)).toThrow();
  expect(() => requireAction("sol", { ...env, FIREBLOCKS_SANDBOX_RUN: "../elsewhere" })).toThrow();
});

test("rejects changed payment intent, new fields and mismatched tokens", () => {
  paymentGuard(config, wallet, "sol", payment);
  for (const change of [
    { sourceCustodyWalletId: "another" },
    { token: usdc },
    { amount: "1" },
    { destination: source },
    { transferId: "other" },
  ]) {
    expect(() => paymentGuard(config, wallet, "sol", { ...payment, ...change })).toThrow();
  }
  expect(() => paymentGuard(config, wallet, "usdc", payment)).toThrow();
});

test("an interrupted send keeps an exclusive durable receipt", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "fireblocks-receipt-"));
  try {
    const handle = await claim(directory, "test", "sol", { idempotencyKey: "test" });
    await handle.close();
    await expect(claim(directory, "test", "sol", {})).rejects.toHaveProperty("code", "EEXIST");
    const value = JSON.parse(await readFile(path.join(directory, "test-sol.jsonl"), "utf8"));
    expect(value.idempotencyKey).toEqual("test");
  } finally {
    await rm(directory, { recursive: true });
  }
});

function balance(owner: string, amount: string) {
  return { owner, mint: usdc, uiTokenAmount: { amount } };
}
const system = "11111111111111111111111111111111";
const nonce = { programId: system, parsed: { type: "advanceNonce", info: { nonceAccount } } };
const landed = {
  slot: 42,
  transaction: {
    signatures: ["sig"],
    message: {
      accountKeys: [{ pubkey: source, signer: true }],
      instructions: [nonce, { programId: program }],
    },
  },
  meta: {
    err: null,
    fee: 5000,
    preTokenBalances: [balance(source, "1000000")],
    postTokenBalances: [],
  },
};

test("a finalized deposit needs the bound payer, nonce advance, strategy and successful execution", () => {
  expect(verifyFinalized(config, "deposit", "sig", landed)).toMatchObject({
    slot: 42,
    nonceAccount,
  });
  const verify = (message: Record<string, unknown>) =>
    verifyFinalized(config, "deposit", "sig", {
      ...landed,
      transaction: {
        ...landed.transaction,
        message: { ...landed.transaction.message, ...message },
      },
    });
  expect(() => verify({ accountKeys: [{ pubkey: destination, signer: true }] })).toThrow();
  expect(() => verify({ accountKeys: [{ pubkey: source, signer: false }] })).toThrow();
  expect(() => verify({ instructions: [{ programId: program }, nonce] })).toThrow();
  expect(() => verify({ instructions: [nonce] })).toThrow();
  const memo = { programId: MEMO_PROGRAM_ADDRESS, parsed: "devnet deposit" };
  expect(verify({ instructions: [nonce, { programId: program }, memo] })).toMatchObject({
    nonceAccount,
  });
  expect(() => verify({ instructions: [memo, nonce, { programId: program }] })).toThrow();
  expect(() =>
    verify({ instructions: [nonce, { programId: program }, { ...memo, programId: system }] })
  ).toThrow();
  expect(() => verifyFinalized(config, "deposit", "another", landed)).toThrow();
  expect(() =>
    verifyFinalized(config, "deposit", "sig", { ...landed, meta: { ...landed.meta, err: {} } })
  ).toThrow();
  expect(() => verifyFinalized(config, "withdraw", "sig", landed)).toThrow();
  verifyFinalized(config, "withdraw", "sig", {
    ...landed,
    meta: { ...landed.meta, postTokenBalances: [balance(source, "1100000")] },
  });
});

test("payment proof checks the SOL instruction or both owners' USDC deltas", () => {
  const parsed = { type: "transfer", info: { source, destination, lamports: 1_000_000 } };
  const sol = {
    ...landed,
    transaction: {
      ...landed.transaction,
      message: { ...landed.transaction.message, instructions: [{ programId: system, parsed }] },
    },
  };
  verifyFinalized(config, "sol", "sig", sol);
  parsed.info.lamports++;
  expect(() => verifyFinalized(config, "sol", "sig", sol)).toThrow();
  const token = {
    ...landed,
    meta: {
      ...landed.meta,
      postTokenBalances: [balance(source, "990000"), balance(destination, "10000")],
    },
  };
  verifyFinalized(config, "usdc", "sig", token);
  token.meta.postTokenBalances.pop();
  expect(() => verifyFinalized(config, "usdc", "sig", token)).toThrow();
});

for (const scenario of [
  "wrong project",
  "missing idempotency key",
  "repeat",
  "review only",
] as const) {
  test(`Chromium submission guard blocks ${scenario}`, async ({ page }) => {
    const endpoint = "/api/dashboard/payments/transfers";
    const sent: unknown[] = [];
    // Intercept every request locally, including the one allowed through the guard.
    await page.route("**/*", async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({ contentType: "text/html", body: "<button>Send</button>" });
      }
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    const guard = await guardSubmissions(page, config.projectId);
    await page.goto(url);
    await page.evaluate(
      ({ endpoint, payment, scenario }) => {
        const button = document.querySelector("button");
        button?.addEventListener("click", async () => {
          await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-project-id": scenario === "wrong project" ? "prj_wrong" : "prj_test",
              "idempotency-key": scenario === "missing idempotency key" ? "" : "abc",
            },
            body: JSON.stringify(payment),
          }).catch(() => {});
        });
      },
      { endpoint, payment, scenario }
    );
    const button = page.getByRole("button");
    const click = () =>
      guard.click(button, endpoint, async (body) => paymentGuard(config, wallet, "sol", body));
    if (scenario === "repeat" || scenario === "review only") {
      if (scenario === "repeat") expect(await click()).toEqual({ ok: true });
      await Promise.all([page.waitForEvent("requestfailed"), button.click()]);
    } else {
      await expect(click()).rejects.toThrow();
    }
    expect(() => guard.check()).toThrow();
    expect(sent).toEqual(scenario === "repeat" ? [payment] : []);
  });
}

test("walkthrough withdrawals are bound to a verified deposit in this project and wallet", () => {
  const events = [
    {
      projectId: config.projectId,
      step: "deposit",
      source,
      walletId: wallet,
      intent: { strategyId: "strategy" },
    },
    { positionId: "position", custody: { signature: "landed" } },
    { finalized: { signature: "landed" } },
  ].map((event) => JSON.stringify(event));
  const data = events.join("\n");
  expect(depositPosition(data, config, wallet)).toBe("position");
  expect(() => depositPosition(data, config, "another")).toThrow();
  expect(() => depositPosition(data, { ...config, projectId: "prj_wrong" }, wallet)).toThrow();
  expect(() => depositPosition(data.replace("landed", "unverified"), config, wallet)).toThrow();
  expect(() => depositPosition(events.slice(0, 2).join("\n"), config, wallet)).toThrow();
});

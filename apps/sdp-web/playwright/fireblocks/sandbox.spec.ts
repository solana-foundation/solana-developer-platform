import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import {
  isTerminalOperationStatus,
  type Operation,
  operationResponseSchema,
} from "@sdp/types/operations";
import {
  ONCHAIN_TRANSFER_SETTLED_STATUSES,
  ONCHAIN_TRANSFER_STATUSES,
  TRANSFER_CHAIN_VERDICT_STATUSES,
} from "@sdp/types/payments";
import { z } from "zod";
import { parseDashboardPathname, projectHref } from "@/lib/dashboard-project-path";
import { rehearsals, rehearse } from "./rehearsal";
import {
  amounts,
  approvalDeadlineMs,
  claim,
  depositPosition,
  identifier,
  type Movement,
  mint,
  origin,
  paymentGuard,
  type ReceiptFields,
  requireAction,
  requireSandbox,
  rpcSuccess,
  settings,
  usdc,
  verifyFinalized,
} from "./sandbox-guards";
import { guardSubmissions } from "./submission-guard";

const directory = path.join(homedir(), ".config/sdp-fireblocks-qa");
const session = path.join(directory, "session.json");
const configPath = path.join(directory, "sandbox.json");
const selected = process.env.FIREBLOCKS_SANDBOX_STEP;
const api = "http://127.0.0.1:8824";
const confirmation = { timeout: 360_000, intervals: [3_000, 6_000, 10_000] };
const dataEnvelope = z.object({ data: z.unknown() });

test.use({
  storageState: selected === "login" ? undefined : session,
  actionTimeout: 35_000,
  navigationTimeout: 90_000,
});
test.setTimeout(720_000);
const visible = { timeout: 35_000 };

// Use the actual dashboard session. Never store a bearer token or send it to the RPC.
async function read(page: Page, project: string, route: string) {
  const url = new URL(page.url());
  assert.equal(url.origin, origin);
  assert.equal(parseDashboardPathname(url.pathname).projectId, project);
  await page.waitForFunction(() => Boolean(window.Clerk?.session));
  const token = await page.evaluate(() => window.Clerk?.session?.getToken());
  assert(token, "Run login again");
  const response = await fetch(`${api}/v1/${route}`, {
    redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      "x-project-id": project,
      "sdp-operation-features": "custody-deadline",
    },
    signal: AbortSignal.timeout(20_000),
  });
  assert(response.ok, `SDP GET ${route.split("?")[0]} returned ${response.status}`);
  return dataEnvelope.parse(await response.json()).data;
}

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch("https://api.devnet.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  assert(response.ok, `Devnet RPC ${method} failed with ${response.status}`);
  return rpcSuccess.parse(await response.json()).result;
}

async function environment(page: Page, project: string) {
  const scope = await read(page, project, "integrations");
  return z.object({ environment: z.literal("sandbox") }).parse(scope).environment;
}

test("sign in manually and open Wallets in the QA sandbox project @login", async ({ page }) => {
  assert.equal(selected, "login");
  await mkdir(directory, { mode: 0o700, recursive: true });
  await chmod(directory, 0o700);
  console.log("Sign in, select your Sandbox project and open Wallets in this window.");
  await page.goto("/dashboard");
  await page.waitForURL(
    (url) => url.origin === origin && /^\/dashboard\/prj_[\w-]+\/wallets\/?$/.test(url.pathname),
    { timeout: 600_000 }
  );
  const projectId = parseDashboardPathname(new URL(page.url()).pathname).projectId;
  assert(projectId);
  await environment(page, projectId);
  const initial = { projectId, vaultId: "0", source: "REPLACE_WITH_SOL_TEST_ADDRESS" };
  await writeFile(configPath, `${JSON.stringify(initial, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  }).catch(async (error) => {
    if (error.code !== "EEXIST") throw error;
    const current = JSON.parse(await readFile(configPath, "utf8"));
    assert.equal(current.projectId, projectId, "Use the same sandbox project as sandbox.json");
  });
  await writeFile(session, JSON.stringify(await page.context().storageState()), { mode: 0o600 });
  await chmod(session, 0o600);
  console.log(`Set your SOL_TEST vaultId and source in ${configPath}`);
});

async function openSandbox(page: Page, step: string) {
  assert.equal(selected, step, "Run one named sandbox step via scripts/fireblocks-qa.sh");
  const config = settings.parse(JSON.parse(await readFile(configPath, "utf8")));
  const go = async (route: string) => {
    await page.goto(projectHref(config.projectId, `/dashboard/${route}`));
    assert.equal(new URL(page.url()).origin, origin);
    assert.equal(parseDashboardPathname(new URL(page.url()).pathname).projectId, config.projectId);
  };
  const gate = await guardSubmissions(page, config.projectId);
  await go("wallets");
  const [scope, genesis] = await Promise.all([
    environment(page, config.projectId),
    rpc("getGenesisHash"),
  ]);
  requireSandbox(config, page.url(), scope, genesis);
  return { config, go, gate, get: (route: string) => read(page, config.projectId, route) };
}
type Sandbox = Awaited<ReturnType<typeof openSandbox>>;

const walletSchema = z.object({
  provider: z.literal("fireblocks"),
  custodyConnectionId: identifier,
  walletId: identifier,
  status: z.literal("active"),
  isRuntimeExecutionAllowed: z.literal(true),
  id: identifier,
  label: z.string().min(1),
  publicKey: z.string(),
});
type Wallet = z.infer<typeof walletSchema>;

async function findWallet({ config, get }: Sandbox) {
  const query = new URLSearchParams({
    view: "summary",
    provider: "fireblocks",
    includeBalances: "false",
  });
  const list = await get(`wallets?${query}`);
  const { wallets } = z
    .object({ wallets: z.array(z.looseObject({ publicKey: z.string() })) })
    .parse(list);
  const matches = wallets.filter((wallet) => wallet.publicKey === config.source);
  assert(matches.length <= 1, "Ambiguous source wallet");
  if (!matches.length) return null;
  const wallet = walletSchema.parse(matches[0]);
  assert.equal(wallet.walletId, `fb_${config.vaultId}`, "Unexpected Fireblocks vault");
  return wallet;
}

const setup = "integrations/fireblocks/connections/new";
test("download a Safe Proxy CSR and resume registration @csr", async ({ page }) => {
  const { go } = await openSandbox(page, "csr");
  await go(setup);
  // The footer names the project. openSandbox verifies its ID, environment and devnet genesis.
  await expect(page.getByText(/^Connects this Fireblocks account to .+\.$/)).toBeVisible(visible);
  await page.getByText("Before your first signing test").click();
  await expect(page.getByText(/Fireblocks manages durable nonces/)).toBeVisible();
  await expect(page.getByText(/Developer Sandbox auto-approves/)).toBeVisible();
  const download = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByRole("button", { name: /^(Generate and download CSR|Download CSR)$/ }).click();
  const destination = path.join(directory, "sdp.csr");
  await (await download).saveAs(destination);
  assert.match(await readFile(destination, "utf8"), /^-----BEGIN CERTIFICATE REQUEST-----/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Download CSR", exact: true })).toBeVisible(
    visible
  );
  console.log(
    `Register this CSR for one Sandbox Editor, then set editorId in sandbox.json: ${destination}`
  );
});

test("verify the Editor and import only the designated vault @connect", async ({ page }) => {
  const sandbox = await openSandbox(page, "connect");
  const { config, go } = sandbox;
  assert(config.editorId, "Set editorId to the public API User ID");
  assert.equal(await findWallet(sandbox), null, "Already imported. Run preflight.");
  await go(setup);
  await expect(page.getByRole("button", { name: "Download CSR", exact: true })).toBeVisible(
    visible
  );
  const connect = page.getByRole("button", { name: "Connect and verify" });
  await expect(connect).toBeDisabled();
  await page.getByLabel("Connection name", { exact: true }).fill("QA Fireblocks Sandbox");
  await page.getByLabel("API user ID", { exact: true }).fill(config.editorId);
  await page.getByRole("button", { name: "Load vaults" }).click();
  const checkbox = page.locator(`input[type="checkbox"][value="${config.vaultId}"]`);
  const more = page.getByRole("button", { name: "Load more vaults" });
  await expect(checkbox.or(more).first()).toBeAttached(visible);
  while (!(await checkbox.count()) && (await more.isVisible())) {
    const count = await page.getByRole("checkbox").count();
    await more.click();
    await expect.poll(() => page.getByRole("checkbox").count(), visible).toBeGreaterThan(count);
  }
  await checkbox.check();
  // biome-ignore lint/security/noSecrets: name of the public vault picker field.
  await expect(page.locator('input[name="fireblocksVaultAccountIds"]')).toHaveValue(config.vaultId);
  await connect.click();
  await expect.poll(() => findWallet(sandbox), { timeout: 90_000 }).toBeTruthy();
});

async function readiness(sandbox: Sandbox) {
  const wallet = await findWallet(sandbox);
  assert(
    wallet,
    "Expected an active BYOK Fireblocks wallet. Check connection, project and address."
  );
  const balance = z
    .object({ value: z.number().int().nonnegative() })
    .parse(await rpc("getBalance", [wallet.publicKey, { commitment: "confirmed" }]));
  return { wallet, lamports: balance.value };
}

test("check balance, fee warnings and the disabled synchronous check @preflight", async ({
  page,
}) => {
  const sandbox = await openSandbox(page, "preflight");
  const { wallet, lamports } = await readiness(sandbox);
  const route = `wallets/${wallet.id}`;
  await sandbox.go(route);
  await expect(page.locator("[data-wallet-balance]")).toBeVisible(visible);
  const warning = page.getByText(/Low SOL balance\./);
  if (lamports < 10_000_000) await expect(warning).toBeVisible(visible);
  else await expect(warning).toHaveCount(0);
  await sandbox.go(`${route}?tab=settings`);
  await expect(page.getByRole("button", { name: "Prove ownership", exact: true })).toBeDisabled(
    visible
  );
  await expect(page.getByText("This wallet's provider does not support the check.")).toBeVisible();
  console.log(
    "Verified " +
      wallet.id +
      " with " +
      lamports +
      " lamports. " +
      (lamports < 10_000_000 ? "Fund SOL_TEST before sending." : "Fee warning threshold met.")
  );
});
type Receipt = Awaited<ReturnType<typeof claim>>;

async function send(
  sandbox: Sandbox,
  wallet: Wallet,
  step: Movement,
  action: (
    record: (intent: ReceiptFields) => Promise<void>,
    save: (event: ReceiptFields) => Promise<void>
  ) => Promise<{ signature: string; slot?: string }>
) {
  const run = requireAction(step, process.env);
  const { config } = sandbox;
  let receipt: Receipt | undefined;
  const start = async (intent: ReceiptFields) => {
    receipt = await claim(directory, run, step, {
      projectId: config.projectId,
      walletId: wallet.id,
      source: config.source,
      step,
      ...intent,
    });
  };
  const save = async (event: ReceiptFields) => {
    assert(receipt);
    await receipt.record(event);
  };
  try {
    const { signature, slot } = await action(start, save);
    let finalized: unknown = null;
    await expect
      .poll(async () => {
        finalized = await rpc("getTransaction", [
          signature,
          {
            encoding: "jsonParsed",
            commitment: "finalized",
            maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
          },
        ]);
        return finalized !== null;
      }, confirmation)
      .toBe(true);
    const proof = verifyFinalized(config, step, signature, finalized);
    if (slot) assert.equal(String(proof.slot), slot, "SDP and RPC finalized slots differ");
    sandbox.gate.check();
    await save({ finalized: proof });
    console.log(`${step} verified on devnet at slot ${proof.slot}: ${signature}`);
  } finally {
    await receipt?.close();
  }
}

const transferSchema = z.object({
  transfer: z.object({
    id: identifier,
    custodyWalletId: identifier,
    source: z.string(),
    destination: z.string(),
    token: z.string(),
    amount: z.string(),
    status: z.enum(ONCHAIN_TRANSFER_STATUSES),
    signature: z.string().nullable(),
    fireblocks: z.object({
      transactionId: identifier.nullable(),
      status: z.string(),
      subStatus: z.string().nullable(),
    }),
  }),
});

for (const step of ["sol", "usdc"] as const) {
  test(`review, send and verify a devnet ${step.toUpperCase()} payment @${step}`, async ({
    page,
  }) => {
    const sandbox = await openSandbox(page, step);
    const { config, go, get, gate } = sandbox;
    const { wallet, lamports } = await readiness(sandbox);
    assert(lamports >= 10_000_000, "Fund SOL_TEST before sending");
    const pay = config.payment;
    assert(pay, "Add a controlled recipient in sandbox.json");
    await go("payments/pay");
    const main = page.locator("main");
    const button = (name: string) => main.getByRole("button", { name, exact: true });
    await button("Contact").click();
    await page.getByPlaceholder("Search contacts").fill(pay.contact);
    await page.getByRole("button", { name: pay.contact }).click();
    await button("Destination").click();
    await page.getByRole("button", { name: pay.account }).click();
    await main.getByRole("button", { name: "Source wallet" }).click();
    // The organization switcher can have the same name as the source wallet.
    const search = page.getByPlaceholder("Search wallets");
    await search.fill(wallet.label);
    await page
      .getByRole("dialog")
      .filter({ has: search })
      .getByRole("button", { name: wallet.label })
      .click();
    await button("Token").click();
    await page.getByRole("button", { name: step.toUpperCase(), exact: true }).click();
    await main.getByLabel("Amount", { exact: true }).fill(amounts[step]);
    await button("Continue to review").click();
    await expect(main.getByText("Review transfer")).toBeVisible(visible);
    await expect(
      main.getByText(/Fireblocks processes this payment.*network fee in SOL/)
    ).toBeVisible();

    await send(sandbox, wallet, step, async (start, save) => {
      const res = await gate.click(
        button("Send transfer"),
        "/api/dashboard/payments/transfers",
        async (body, idempotencyKey) => {
          paymentGuard(config, wallet.id, step, body);
          await start({
            destination: pay.destination,
            mint: mint[step],
            amount: amounts[step],
            idempotencyKey,
          });
        }
      );
      const { transfer } = transferSchema.parse(dataEnvelope.parse(res).data);
      const id = transfer.id;
      await save({ transferId: id, providerTransactionId: transfer.fireblocks.transactionId });
      if (transfer.status === "processing" && !transfer.signature) {
        await expect(
          main.getByText(
            transfer.fireblocks.transactionId
              ? /Payment submitted to Fireblocks/
              : /checking whether Fireblocks received/
          )
        ).toBeVisible(visible);
        await expect(main.getByText("Transfer sent", { exact: true })).toHaveCount(0);
      }
      const current = async () =>
        transferSchema.parse(await get(`payments/transfers/${id}`)).transfer;
      let settled = transfer;
      await expect
        .poll(async () => {
          settled = await current();
          return TRANSFER_CHAIN_VERDICT_STATUSES.some((status) => status === settled.status);
        }, confirmation)
        .toBe(true);
      expect(settled).toMatchObject({
        id,
        custodyWalletId: wallet.id,
        source: config.source,
        destination: pay.destination,
        token: mint[step],
        amount: amounts[step],
        fireblocks: { status: "COMPLETED" },
      });
      expect(ONCHAIN_TRANSFER_SETTLED_STATUSES).toContain(settled.status);
      const providerId = identifier.parse(settled.fireblocks.transactionId);
      if (transfer.fireblocks.transactionId)
        assert.equal(transfer.fireblocks.transactionId, providerId);
      assert(settled.signature);
      await save({ providerTransactionId: providerId, signature: settled.signature });
      await go(`payments/transactions/${id}`);
      await expect(page.getByText(providerId, { exact: true }).first()).toBeVisible(visible);
      const { status, subStatus } = settled.fireblocks;
      const displayedStatus = subStatus ? `${status} · ${subStatus}` : status;
      await expect(page.getByText(displayedStatus, { exact: true })).toBeVisible(visible);
      return { signature: settled.signature };
    });
  });
}

// Cross-check the worker's durable evidence even when Sandbox approves too
// quickly for a browser to observe sign_in_provider. Select no credential or wire data.
function custodyProof(sandbox: Sandbox, wallet: Wallet, operation: Operation) {
  const output = execFileSync(
    "docker",
    [
      "compose",
      "-p",
      "sdp-fireblocks-qa",
      "-f",
      "../../infra/postgres/docker-compose.yml",
      "-f",
      "../../scripts/fireblocks-qa.compose.yml",
      "exec",
      "-T",
      "postgres",
      "psql",
      "-XAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "sdp",
      "-d",
      z
        .string()
        .regex(/^sdp(_[a-z0-9_]{1,40})?$/)
        .parse(process.env.FIREBLOCKS_QA_DATABASE),
      "-v",
      `operation=${identifier.parse(operation.id)}`,
      "-v",
      `project=${sandbox.config.projectId}`,
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      input: [
        "BEGIN READ ONLY;",
        "SELECT row_to_json(proof) FROM (SELECT e.provider_transaction_id, e.provider_status,",
        "e.approval_deadline, e.signature, e.finalized_context->>'slot' AS slot,",
        "e.binding->>'sourceAddress' AS source, e.custody_wallet_id, e.binding->'account'->>'connectionId' AS connection",
        "FROM custody_async_transactions e JOIN operation_attempts a",
        "ON (a.id,a.project_id,a.environment,a.organization_id) = (e.external_id,e.project_id,e.environment,e.organization_id)",
        "WHERE a.operation_id=:'operation' AND e.project_id=:'project' AND e.environment='sandbox'",
        "AND a.execution_lane='async' AND e.status='completed'",
        "AND e.verification_status='verified'",
        // biome-ignore lint/security/noSecrets: fixed SQL filter on a public provider name.
        "AND e.binding->>'provider'='fireblocks'",
        "AND e.binding->'account'->>'mode'='byok') proof;",
        "COMMIT;",
      ].join("\n"),
    }
  );
  const rows = output.split("\n").filter((row) => row.startsWith("{"));
  assert.equal(rows.length, 1, "Expected one verified sandbox Fireblocks execution");
  return z
    .object({
      provider_transaction_id: identifier,
      provider_status: z.literal("COMPLETED"),
      approval_deadline: z.string().min(1),
      signature: z.string().min(1),
      slot: z.string().regex(/^\d+$/),
      source: z.literal(wallet.publicKey),
      custody_wallet_id: z.literal(wallet.id),
      connection: z.literal(wallet.custodyConnectionId),
    })
    .parse(JSON.parse(rows[0]));
}

const operationFrom = (body: unknown) =>
  operationResponseSchema.parse(dataEnvelope.parse(body).data).operation;

for (const scenario of ["review", "deposit", "withdraw", ...rehearsals] as const) {
  const step =
    scenario === "review" || scenario === "deposit" || scenario === "withdraw"
      ? scenario
      : "rehearse";
  test(`Earn ${scenario} @${step}`, async ({ page }) => {
    const sandbox = await openSandbox(page, step);
    const { config, go, get, gate } = sandbox;
    const { wallet, lamports } = await readiness(sandbox);
    const earn = config.earn;
    assert(earn, "Configure a devnet USDC strategy");
    const withdraw = step === "withdraw";
    const kind = withdraw ? "withdraw" : "deposit";
    let positionId = earn.positionId;
    if (withdraw) {
      if (process.env.FIREBLOCKS_SANDBOX_WALK === "1") {
        const run = requireAction("withdraw", process.env);
        const receipt = await readFile(path.join(directory, `${run}-deposit.jsonl`), "utf8");
        positionId = depositPosition(receipt, config, wallet.id);
      }
      assert(positionId, "Use the positionId from a settled deposit receipt");
      const position = await get(`earn/positions/${encodeURIComponent(positionId)}`);
      expect(position).toMatchObject({
        strategyId: earn.strategyId,
        source: { walletId: wallet.id },
      });
    }
    await go(`markets/earn/${encodeURIComponent(earn.strategyId)}`);
    const section = page.getByRole("region", {
      name: withdraw ? /^Withdraw from / : /^Deposit into /,
    });
    const action = page
      .getByRole("button", { name: withdraw ? "Withdraw" : "Deposit", exact: true })
      .first();
    await expect(action).toBeVisible(visible);
    if (!(await section.isVisible())) await action.click();
    const choose = async (name: string, label: string) => {
      const field = section.getByRole("combobox", { name, exact: true });
      await expect(field).toBeVisible(visible);
      if ((await field.textContent())?.trim() !== label) {
        await field.click();
        await page.getByRole("option", { name: label, exact: true }).click();
      }
      await expect(field).toHaveText(label);
    };
    if (withdraw) {
      // A single position has a fixed payout wallet instead of a position picker.
      const picker = section.getByRole("combobox", { name: "From the position of", exact: true });
      const paidTo = section.getByRole("term").filter({ hasText: /^Paid to$/ });
      await expect(picker.or(paidTo)).toBeVisible(visible);
      if (await picker.isVisible()) {
        await choose("From the position of", wallet.label);
      } else {
        await expect(section.getByRole("definition").filter({ hasText: wallet.label })).toHaveText(
          wallet.label
        );
      }
    } else {
      await choose("From", wallet.label);
      await choose("Pay with", "USDC");
    }
    await section.getByLabel("Amount", { exact: true }).fill(amounts[kind]);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url() === `${origin}/api/dashboard/markets/earn/${kind}` &&
          r.request().method() === "POST",
        { timeout: 90_000 }
      ),
      section.getByRole("button", { name: "Review", exact: true }).click(),
    ]);
    assert(response.ok(), `Preparation failed: HTTP ${response.status()}`);
    const prepared = operationFrom(await response.json());
    const id = identifier.parse(prepared.id);
    const amount = { mint: usdc, value: amounts[kind] };
    expect(prepared).toMatchObject({
      status: "prepared",
      environment: "sandbox",
      kind: `earn.${kind}`,
      nextAction: { type: "submit" },
      intent: withdraw
        ? {
            kind: "earn.withdraw",
            positionId,
            amount: { ...amount, kind: "token" },
          }
        : {
            kind: "earn.deposit",
            strategyId: earn.strategyId,
            source: { walletId: wallet.id },
            amount,
          },
    });
    assert(!prepared.intent.feePayer);
    assert((prepared.intent.slippageBps ?? 0) <= 50);
    const confirm = section.getByRole("button", {
      name: withdraw ? /^Withdraw 0\.1 USDC$/ : /^Deposit 1 USDC$/,
    });
    await expect(confirm).toBeVisible(visible);
    if (step === "rehearse") {
      assert(scenario !== "review" && scenario !== "deposit" && scenario !== "withdraw");
      await rehearse(page, confirm, prepared, scenario);
      gate.check();
      return;
    }
    if (step === "review") {
      gate.check();
      console.log(`Reviewed only. No submit. Prepared operation ${id}`);
      return;
    }
    assert(lamports >= 10_000_000, "Fund SOL_TEST before submitting");
    await send(sandbox, wallet, step, async (start, save) => {
      const submitted = operationFrom(
        await gate.click(
          confirm,
          `/api/dashboard/operations/${id}/submit`,
          async (body, idempotencyKey) => {
            assert.deepEqual(body, { actionId: prepared.actionId, version: prepared.version });
            await start({ operationId: id, intent: prepared.intent, idempotencyKey });
          }
        )
      );
      assert.equal(submitted.id, id);
      const current = async () =>
        operationResponseSchema.parse(await get(`operations/${id}`)).operation;
      let providerId: string | undefined;
      let deadlineMs: number | undefined;
      let final = submitted;
      // Submit usually just queues work. GET negotiates the approval deadline.
      // A fast auto-approval can legitimately skip this state.
      await expect
        .poll(async () => {
          const operation = await current();
          assert.equal(operation.id, id);
          const handoff = operation.nextAction;
          assert.notEqual(handoff?.type, "sign_transaction");
          if (handoff?.type === "sign_in_provider") {
            assert.equal(handoff.provider, "fireblocks");
            assert(handoff.expiresAt);
            const currentDeadlineMs = approvalDeadlineMs(handoff.expiresAt);
            if (!providerId) {
              providerId = handoff.providerTransactionId;
              deadlineMs = currentDeadlineMs;
              await save({ providerTransactionId: providerId, deadline: handoff.expiresAt });
            }
            assert.equal(handoff.providerTransactionId, providerId);
            assert.equal(currentDeadlineMs, deadlineMs);
            if (await page.getByText(handoff.instructions, { exact: true }).first().isVisible()) {
              await expect(page.getByText(/^Approve by /).first()).toBeVisible();
              await expect(confirm).toHaveCount(0);
            }
          }
          final = operation;
          return isTerminalOperationStatus(operation.status);
        }, confirmation)
        .toBe(true);
      expect(final).toMatchObject({
        id,
        environment: "sandbox",
        status: "completed",
        intent: prepared.intent,
        result: { source: { walletId: wallet.id }, settlementOutcome: "delivered" },
      });
      assert(final.result?.signature);
      const proof = custodyProof(sandbox, wallet, final);
      assert.equal(proof.signature, final.result.signature);
      if (providerId) assert.equal(proof.provider_transaction_id, providerId);
      const recordedDeadlineMs = approvalDeadlineMs(proof.approval_deadline);
      if (deadlineMs !== undefined) assert.equal(recordedDeadlineMs, deadlineMs);
      await save({ positionId: final.result.positionId, custody: proof });
      const outcome = page.locator("[data-earn-section-outcome]");
      await expect(outcome).toHaveAttribute("data-earn-section-outcome", "landed", visible);
      await expect(outcome).toContainText(
        withdraw ? "Withdrawal confirmed" : "Deposit confirmed",
        visible
      );
      await expect(outcome.getByRole("link")).toHaveAttribute(
        "href",
        new RegExp(final.result.signature)
      );
      return { signature: final.result.signature, slot: proof.slot };
    });
  });
}

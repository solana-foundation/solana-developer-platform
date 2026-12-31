import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES } from "@sdp/types/earn";
import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import {
  OPERATION_STATUSES,
  type Operation,
  operationIntentSchema,
  operationNextActionSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";

const withdrawal = operationIntentSchema.options[1].omit({ kind: true }).extend({
  route: z.enum(EARN_WITHDRAWAL_EXIT_ROUTE_IDS).optional(),
});

/**
 * Every JSON block on these pages is titled: a request body, parsed by the
 * schema the API uses, or a named response sample.
 */
const examples = [
  {
    page: "quickstart",
    requests: [
      {
        path: "/v1/earn/deposit",
        title: "deposit.json",
        schema: operationIntentSchema.options[0].omit({ kind: true }),
      },
      {
        path: "/v1/operations/{operationId}/submit",
        title: "submission.json",
        schema: submitOperationSchema,
      },
    ],
    responses: ["202 response (trimmed)"],
  },
  {
    page: "api-overview",
    requests: [],
    responses: ["Strategy (trimmed)", "Position (trimmed)", "Operation (trimmed)"],
  },
  {
    page: "withdrawals",
    requests: [
      {
        path: "/v1/earn/withdraw",
        title: "withdrawal.json",
        schema: withdrawal,
      },
      {
        path: "/v1/earn/withdraw",
        title: "withdrawal-payout.json",
        schema: withdrawal,
      },
      {
        path: "/v1/earn/withdraw",
        title: "withdrawal-route.json",
        schema: withdrawal,
      },
    ],
    responses: ["Withdrawal terms after refresh (trimmed)", "Withdrawal above the position value"],
  },
] as const;

describe("Earn core guide examples", () => {
  for (const { page, requests, responses } of examples) {
    it(`${page} uses valid requests for each documented operation`, async () => {
      const source = await readFile(
        new URL(`../content/docs/earn/${page}.mdx`, import.meta.url),
        "utf8"
      );
      const blocks = [
        ...source.matchAll(/```json(?:[ \t]+title="([^"]*)")?[^\n]*\n([\s\S]*?)```/g),
      ];
      assert.deepEqual(
        blocks.map(([, title]) => title ?? "untitled").sort(),
        [...requests.map(({ title }) => title), ...responses].sort(),
        "Every JSON block is a validated request or a named response"
      );
      for (const title of responses) {
        const body = blocks.find(([, blockTitle]) => blockTitle === title)?.[2] ?? "";
        assert.doesNotThrow(() => JSON.parse(body), `Invalid JSON in ${title}`);
      }
      for (const { path, title, schema } of requests) {
        assert.ok(source.includes(`POST ${path}`), `Expected documented POST ${path}`);
        const body = blocks.find(([, blockTitle]) => blockTitle === title)?.[2] ?? "";
        // Replace only the documented placeholder; keep the base64 validator active.
        schema.parse(JSON.parse(body.replaceAll("<base64-signed-transaction>", "AQ==")));
      }
    });
  }
});

describe("Earn lifecycle tables", () => {
  for (const [page, column, values] of [
    ["api-overview", "`status`", OPERATION_STATUSES],
    [
      "integration-details",
      "`nextAction.type`",
      [...operationNextActionSchema.options.map((action) => action.shape.type.value), "null"],
    ],
    ["withdrawals", "Route `id`", EARN_WITHDRAWAL_EXIT_ROUTE_IDS],
    ["withdrawals", "Request status", EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES],
  ] as const) {
    it(`keeps ${column} in sync with the API`, async () => {
      const guide = await readFile(
        new URL(`../content/docs/earn/${page}.mdx`, import.meta.url),
        "utf8"
      );
      const table = guide.split(/\r?\n\r?\n/).find((block) => block.startsWith(`| ${column} |`));
      assert.ok(table, `Expected a ${column} table`);
      const names = table
        .split(/\r?\n/)
        .slice(2)
        .map((row) => row.split("|")[1]?.trim().replaceAll("`", ""));
      assert.deepEqual(names.sort(), [...values].sort());
    });
  }
});

describe("Earn example mints", () => {
  for (const file of [
    "../content/docs/earn/quickstart.mdx",
    "../content/docs/earn/strategies.mdx",
    "../content/docs/earn/deposits.mdx",
    "../content/docs/earn/withdrawals.mdx",
    "../../../examples/earn-quickstart/devnet.ts",
  ]) {
    it(`${file} copies only mints SDP knows`, async () => {
      const source = await readFile(new URL(file, import.meta.url), "utf8");
      const mints = source.match(/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g) ?? [];
      assert.ok(mints.length > 0, "Expected a mint");
      assert.deepEqual(
        mints.filter((mint) => !WELL_KNOWN_TOKEN_BY_MINT.has(mint)),
        []
      );
    });
  }
});

interface QuickstartOperation {
  id: string;
  status: Operation["status"];
  actionId: string;
  version: number;
  nextAction: Operation["nextAction"];
}

const prepared: QuickstartOperation = {
  id: "op_1",
  status: "prepared",
  actionId: "opa_1",
  version: 1,
  nextAction: {
    type: "sign_transaction",
    transaction: "unsigned",
    lastValidBlockHeight: "1",
    expiresAt: null,
  },
};
const waiting: QuickstartOperation = {
  ...prepared,
  status: "submitted",
  nextAction: { type: "wait", reason: "Confirming" },
};
const completed: QuickstartOperation = { ...prepared, status: "completed", nextAction: null };

const answer = (operation: QuickstartOperation, init?: ResponseInit) =>
  Response.json({ data: { operation } }, init);

/**
 * Runs the page's TypeScript steps as one script against queued answers, with a stand-in
 * wallet and clock. It fails on a name that no step defines, as it would for a reader.
 */
async function runQuickstart(answers: Response[]) {
  const guide = await readFile(
    new URL("../content/docs/earn/quickstart.mdx", import.meta.url),
    "utf8"
  );
  const steps = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)].map(([, code]) => code).join("\n");
  const script = stripTypeScriptTypes(steps).replace(/^import .*$/m, "");
  const requests: { method: string; path: string; body?: string }[] = [];
  const printed: QuickstartOperation[] = [];
  let elapsedMs = 0;
  await runInNewContext(`(async () => { ${script}\n})()`, {
    openWallet: async () => ({ address: "<wallet-address>", sign: async () => "AQ==" }),
    process: { env: { SDP_API_KEY: "api-key" } },
    crypto,
    Date: { now: () => elapsedMs },
    setTimeout: (done: () => void, ms: number) => {
      elapsedMs += ms;
      done();
    },
    console: { log: (operation: QuickstartOperation) => printed.push(operation) },
    fetch: async (url: string, { method = "GET", body }: { method?: string; body?: string }) => {
      requests.push({ method, path: new URL(url).pathname, body });
      const next = answers.shift();
      assert.ok(next, `Unexpected ${method} ${url}`);
      return next;
    },
  });
  return { requests, printed, elapsedSeconds: elapsedMs / 1000 };
}

describe("Earn quickstart steps", () => {
  it("deposit from the page alone and wait out a 429", async () => {
    const { requests, printed, elapsedSeconds } = await runQuickstart([
      answer(prepared, { status: 202 }),
      answer(waiting, { status: 202 }),
      Response.json({}, { status: 429, headers: { "Retry-After": "20" } }),
      answer(completed),
    ]);

    assert.deepEqual(
      requests.map(({ method, path }) => `${method} ${path}`),
      [
        "POST /v1/earn/deposit",
        "POST /v1/operations/op_1/submit",
        "GET /v1/operations/op_1",
        "GET /v1/operations/op_1",
      ]
    );
    const [deposit, submission] = requests.map(({ body }) => (body ? JSON.parse(body) : undefined));
    operationIntentSchema.options[0].omit({ kind: true }).parse(deposit);
    assert.deepEqual(submitOperationSchema.parse(submission), {
      actionId: "opa_1",
      version: 1,
      signedTransaction: "AQ==",
    });
    assert.equal(elapsedSeconds, 3 + 20 + 3);
    assert.deepEqual(printed, [completed]);
  });

  it("submit a custody wallet's action without signed bytes", async () => {
    const { requests } = await runQuickstart([
      answer({ ...prepared, nextAction: { type: "submit" } }, { status: 202 }),
      answer(completed, { status: 202 }),
    ]);
    assert.deepEqual(submitOperationSchema.parse(JSON.parse(requests[1]?.body ?? "")), {
      actionId: "opa_1",
      version: 1,
    });
  });

  it("read a replayed operation again before signing", async () => {
    const { requests } = await runQuickstart([
      answer(prepared, { status: 202, headers: { "Idempotent-Replayed": "true" } }),
      answer(completed),
    ]);
    assert.deepEqual(
      requests.map(({ method, path }) => `${method} ${path}`),
      ["POST /v1/earn/deposit", "GET /v1/operations/op_1"]
    );
  });

  it("stop polling after two minutes", async () => {
    const { printed, elapsedSeconds } = await runQuickstart([
      answer(prepared, { status: 202 }),
      ...Array.from({ length: 41 }, () => answer(waiting)),
    ]);
    assert.equal(elapsedSeconds, 120);
    assert.deepEqual(printed, [waiting]);
  });
});

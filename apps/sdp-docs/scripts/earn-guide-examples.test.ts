import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES } from "@sdp/types/earn";
import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import {
  OPERATION_STATUSES,
  operationIntentSchema,
  operationNextActionSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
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

describe("Earn quickstart submission", () => {
  for (const action of ["sign_transaction", "submit"] as const) {
    it(`submits a ${action} action with the matching body`, async () => {
      const guide = await readFile(
        new URL("../content/docs/earn/quickstart.mdx", import.meta.url),
        "utf8"
      );
      const snippet = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)]
        .map(([, code]) => code)
        .find((code) => code.includes("/submit"));
      assert.ok(snippet, "Expected the TypeScript submit example");

      const operation = { id: "op_1", actionId: "opa_1", version: 1, nextAction: { type: action } };
      const signature = action === "sign_transaction" ? { signedTransaction: "AQ==" } : {};
      const queued = { ...operation, nextAction: { type: "wait" } };
      const current: unknown = await runInNewContext(
        `(async () => { ${snippet}\nreturn current; })()`,
        {
          api: "https://api.example.test",
          headers: {},
          submitKey: "submit-key",
          operation,
          ...signature,
          fetch: async (url: string, init: { body: string }) => {
            assert.equal(url, "https://api.example.test/v1/operations/op_1/submit");
            assert.deepEqual(submitOperationSchema.parse(JSON.parse(init.body)), {
              actionId: operation.actionId,
              version: operation.version,
              ...signature,
            });
            return Response.json({ data: { operation: queued } }, { status: 202 });
          },
        }
      );
      assert.deepEqual(current, queued);
    });
  }
});

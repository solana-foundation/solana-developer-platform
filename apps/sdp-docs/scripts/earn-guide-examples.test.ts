import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { operationIntentSchema, submitOperationSchema } from "@sdp/types/operations";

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
        schema: operationIntentSchema.options[1].omit({ kind: true }),
      },
      {
        path: "/v1/earn/withdraw",
        title: "withdrawal-route.json",
        schema: operationIntentSchema.options[1].omit({ kind: true }),
      },
    ],
    responses: ["Prepared withdrawal terms (trimmed)"],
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
      for (const { path, title, schema } of requests) {
        assert.ok(source.includes(`POST ${path}`), `Expected documented POST ${path}`);
        const body = blocks.find(([, blockTitle]) => blockTitle === title)?.[2] ?? "";
        // Replace only the documented placeholder; keep the base64 validator active.
        schema.parse(JSON.parse(body.replaceAll("<base64-signed-transaction>", "AQ==")));
      }
    });
  }
});

describe("Earn quickstart submission", () => {
  async function quickstartSteps() {
    const guide = await readFile(
      new URL("../content/docs/earn/quickstart.mdx", import.meta.url),
      "utf8"
    );
    const [prepare, submit, poll] = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)].map(
      ([, code]) => code
    );
    assert.ok(
      prepare?.includes("/earn/deposit") &&
        submit?.includes("/submit") &&
        poll?.includes("/operations/")
    );
    return { prepare, submit, poll };
  }

  it("polls a direct wallet broadcast through discovery and settlement without submitting", async () => {
    const { prepare, poll } = await quickstartSteps();
    const prepared = { id: "op_1", status: "prepared", nextAction: { type: "sign_transaction" } };
    const completed = { id: prepared.id, status: "completed", nextAction: null };
    const states = [
      prepared,
      { ...prepared, status: "queued", nextAction: { type: "wait" } },
      completed,
    ];
    const result: unknown = await runInNewContext(
      `(async () => { ${prepare}\n${poll}\nreturn operation; })()`,
      {
        apiKey: "test",
        prepareKey: "prepare-key",
        deposit: {},
        setTimeout: (resolve: () => void) => resolve(),
        fetch: async (url: string, init: { method?: string }) => {
          const path = new URL(url).pathname;
          if (init.method === "POST") {
            assert.equal(path, "/v1/earn/deposit");
            return Response.json({ data: { operation: prepared } }, { status: 202 });
          }
          assert.equal(path, "/v1/operations/op_1");
          const operation = states.shift();
          assert.ok(operation, "Polling must stop after completion");
          return Response.json({ data: { operation } });
        },
      }
    );
    assert.deepEqual(result, completed);
  });

  for (const action of ["sign_transaction", "submit"] as const) {
    it(`submits a ${action} action with the matching body`, async () => {
      const { submit } = await quickstartSteps();
      const operation = { id: "op_1", actionId: "opa_1", version: 1, nextAction: { type: action } };
      const signature = action === "sign_transaction" ? { signedTransaction: "AQ==" } : {};
      const queued = { ...operation, nextAction: { type: "wait" } };
      const current: unknown = await runInNewContext(
        `(async () => { ${submit}\nreturn operation; })()`,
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

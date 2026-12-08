import assert from "node:assert/strict";
import { it } from "node:test";
import { z } from "zod";
import { positiveInteger, readEnv, withRetries } from "@/utils";

it("names every missing, empty or invalid setting and none of the values", () => {
  process.env.SETTING_SET = "value-q83";
  process.env.SETTING_EMPTY = "";
  process.env.SETTING_ZERO = "0";

  assert.throws(
    () =>
      readEnv({
        SETTING_SET: z.string().min(1),
        SETTING_UNSET: z.string().min(1),
        SETTING_EMPTY: z.string().min(1),
        SETTING_ZERO: positiveInteger,
      }),
    { message: "invalid settings: SETTING_UNSET, SETTING_EMPTY, SETTING_ZERO" }
  );
});

it("retries a failing task after each delay and returns its first success", async () => {
  const slept: number[] = [];
  const retried: number[] = [];
  let calls = 0;
  const result = await withRetries(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("fetch failed");
      return "keys";
    },
    {
      delaysMs: [10, 20, 40],
      onRetry: (_error, attempt) => retried.push(attempt),
      sleep: async (ms) => {
        slept.push(ms);
      },
    }
  );
  assert.equal(result, "keys");
  assert.deepEqual(slept, [10, 20]);
  assert.deepEqual(retried, [1, 2]);
});

it("throws the last attempt's error once every delay is spent", async () => {
  let calls = 0;
  await assert.rejects(
    withRetries(
      async () => {
        calls += 1;
        throw new Error(`fetch failed ${calls}`);
      },
      { delaysMs: [10, 20], onRetry: () => {}, sleep: async () => {} }
    ),
    { message: "fetch failed 3" }
  );
  assert.equal(calls, 3);
});

it("hands onRetry an Error even when the task throws something else", async () => {
  const errors: Error[] = [];
  const result = await withRetries(
    async () => {
      if (errors.length === 0) throw "fetch failed";
      return "keys";
    },
    { delaysMs: [10], onRetry: (error) => errors.push(error), sleep: async () => {} }
  );
  assert.equal(result, "keys");
  assert.equal(errors[0]?.message, "fetch failed");
  assert.equal(errors[0]?.cause, "fetch failed");
});

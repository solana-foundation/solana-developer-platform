import assert from "node:assert/strict";
import type { Locator, Page } from "@playwright/test";
import { origin } from "./sandbox-guards";

// Deny submissions until the test has checked the review screen. Consume approval
// before any await, including the receipt fsync, so concurrent requests cannot race.
export async function guardSubmissions(page: Page, project: string) {
  type Check = (body: unknown, key: string) => Promise<void>;
  let permit: { path: string; check: Check; fail: (error: unknown) => void } | undefined;
  const blocked: string[] = [];
  await page.route(
    /\/api\/dashboard\/(?:operations\/[^/]+\/submit|payments\/transfers)(?:[/?#]|$)/,
    async (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.fallback();
      const current = permit;
      permit = undefined;
      try {
        assert(current, "Unarmed or repeated submission");
        assert.equal(request.method(), "POST");
        assert.equal(request.url(), origin + current.path);
        assert.equal(request.headers()["x-project-id"], project);
        const key = request.headers()["idempotency-key"];
        assert(key, "Missing idempotency key");
        await current.check(request.postDataJSON(), key);
      } catch (error) {
        blocked.push(new URL(request.url()).pathname);
        current?.fail(error);
        return route.abort("blockedbyclient");
      }
      return route.fallback();
    }
  );
  return {
    async click(button: Locator, path: string, check: Check): Promise<unknown> {
      assert.deepEqual(blocked, []);
      const failure = new Promise<never>((_, fail) => {
        permit = { path, check, fail };
      });
      try {
        const [response] = await Promise.race([
          failure,
          Promise.all([
            page.waitForResponse(
              (r) => r.url() === origin + path && r.request().method() === "POST",
              { timeout: 90_000 }
            ),
            button.click(),
          ]),
        ]);
        assert(
          response.ok(),
          `Submission returned HTTP ${response.status()}. Reconcile the receipt.`
        );
        return await response.json();
      } finally {
        permit = undefined;
      }
    },
    check() {
      assert.deepEqual(blocked, [], "Unexpected or duplicate submission");
    },
  };
}

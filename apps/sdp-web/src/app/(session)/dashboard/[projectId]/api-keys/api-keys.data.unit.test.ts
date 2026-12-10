import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testApiKey } from "@/test/api-keys";
import { sdpApiClientAnswering } from "@/test/sdp-api-client";
import { fetchApiKey } from "./api-keys.data";

const KEY = testApiKey({
  id: "key/1",
  grants: ["transfers.execute"],
  walletScope: "selected",
  walletIds: ["wallet_a"],
  expiresAt: "2027-01-15T10:30:00.000Z",
  allowedIps: ["203.0.113.10"],
});

describe("fetchApiKey", () => {
  it("reads the key at its own path", async () => {
    const { client, paths } = sdpApiClientAnswering(() => Response.json({ data: KEY }));

    await expect(fetchApiKey(client, "key/1")).resolves.toEqual(KEY);
    expect(paths).toEqual(["/v1/api-keys/key%2F1"]);
  });

  it("normalizes timestamps from an older API revision", async () => {
    const { client } = sdpApiClientAnswering(() =>
      Response.json({
        data: {
          ...KEY,
          createdAt: "2026-11-01 06:30:45",
          lastUsedAt: "2026-11-01T06:42:00Z",
          expiresAt: "2027-01-15T05:30:00-05:00",
        },
      })
    );

    await expect(fetchApiKey(client, "key/1")).resolves.toEqual({
      ...KEY,
      createdAt: "2026-11-01T06:30:45.000Z",
      lastUsedAt: "2026-11-01T06:42:00.000Z",
    });
  });

  it("answers null for a key the Project does not have", async () => {
    const { client } = sdpApiClientAnswering(() => new Response(null, { status: 404 }));

    await expect(fetchApiKey(client, "missing")).resolves.toBeNull();
  });

  it("fails on any other error", async () => {
    const { client } = sdpApiClientAnswering(() => new Response(null, { status: 500 }));

    await expect(fetchApiKey(client, "key/1")).rejects.toThrow("Unable to load API key (500)");
  });

  it("fails on an answer that is not a key", async () => {
    const { client } = sdpApiClientAnswering(() =>
      Response.json({ data: { ...KEY, status: "paused" } })
    );

    await expect(fetchApiKey(client, "key/1")).rejects.toBeInstanceOf(z.ZodError);
  });
});

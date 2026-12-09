// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import useSWR, { type Cache, SWRConfig, useSWRConfig } from "swr";
import { afterEach, describe, expect, it } from "vitest";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";

afterEach(() => {
  cleanup();
});

/** A read that never answers, so a mount shows only what the cache or its seed holds. */
const pending = () => new Promise<string>(() => {});

describe("evictApiKeys", () => {
  it("drops the list's and the written key's cached answers, so the next mount shows its server seed", async () => {
    const cache: Cache = new Map();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ provider: () => cache }}>{children}</SWRConfig>
    );
    const earlierVisit = renderHook(
      () => ({
        list: useSWR(apiKeysQueryKeys.list(), async () => "List before the edit"),
        detail: useSWR(apiKeysQueryKeys.detail("key_1"), async () => "Key before the edit"),
        mutate: useSWRConfig().mutate,
      }),
      { wrapper }
    );
    await waitFor(() =>
      expect(earlierVisit.result.current.detail.data).toBe("Key before the edit")
    );
    await waitFor(() => expect(earlierVisit.result.current.list.data).toBe("List before the edit"));
    const { mutate } = earlierVisit.result.current;
    earlierVisit.unmount();

    await evictApiKeys(mutate, ["key_1"]);

    const nextVisit = renderHook(
      () => ({
        list: useSWR(apiKeysQueryKeys.list(), pending, { fallbackData: "Server list" }),
        detail: useSWR(apiKeysQueryKeys.detail("key_1"), pending, { fallbackData: "Server key" }),
      }),
      { wrapper }
    );
    expect(nextVisit.result.current.list.data).toBe("Server list");
    expect(nextVisit.result.current.detail.data).toBe("Server key");
  });
});

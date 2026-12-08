import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/helpers/deferred";
import { createProviderReadCache } from "./provider-read-cache";

afterEach(() => {
  vi.useRealTimers();
});

describe("createProviderReadCache", () => {
  it("shares one read among concurrent callers of a key", async () => {
    const cache = createProviderReadCache<string>(1_000);
    const answer = deferred<string>();
    const load = vi.fn(() => answer.promise);

    const reads = [cache.read("key", load), cache.read("key", load)];
    answer.resolve("answer");

    await expect(Promise.all(reads)).resolves.toEqual(["answer", "answer"]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps an answer for its lifetime counted from when the answer arrived", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const cache = createProviderReadCache<string>(5_000);
    const answer = deferred<string>();
    const first = cache.read("key", () => answer.promise);
    vi.setSystemTime(2_000);
    answer.resolve("first");
    await first;
    const load = vi.fn(async () => "second");

    vi.setSystemTime(6_999);
    await expect(cache.read("key", load)).resolves.toBe("first");
    vi.setSystemTime(7_000);
    await expect(cache.read("key", load)).resolves.toBe("second");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("never keeps a failed read", async () => {
    const cache = createProviderReadCache<string>(60_000);

    await expect(
      cache.read("key", async () => {
        throw new Error("provider unavailable");
      })
    ).rejects.toThrow("provider unavailable");
    await expect(cache.read("key", async () => "answer")).resolves.toBe("answer");
  });

  it("holds at most 100 keys, evicting the oldest first", async () => {
    const cache = createProviderReadCache<string>(60_000);
    for (let index = 0; index <= 100; index++)
      await cache.read(`key-${index}`, async () => `first-${index}`);
    const load = vi.fn(async () => "second");

    await expect(cache.read("key-1", load)).resolves.toBe("first-1");
    await expect(cache.read("key-100", load)).resolves.toBe("first-100");
    await expect(cache.read("key-0", load)).resolves.toBe("second");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

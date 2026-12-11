// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import useSWR, { type ScopedMutator, useSWRConfig } from "swr";
import { afterEach, describe, expect, it } from "vitest";
import { required } from "@/test/required";
import { FreshSWRCache } from "@/test/swr";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";

afterEach(() => {
  cleanup();
});

/** A read that never answers, so a mount shows only what the cache or its seed holds. */
const pending = () => new Promise<string>(() => {});

function EarlierVisit({ onMutate }: { onMutate: (mutate: ScopedMutator) => void }) {
  const list = useSWR(apiKeysQueryKeys.list(), async () => "List before the edit");
  const detail = useSWR(apiKeysQueryKeys.detail("key_1"), async () => "Key before the edit");
  const { mutate } = useSWRConfig();
  useEffect(() => onMutate(mutate), [onMutate, mutate]);
  return <p>{`${list.data} / ${detail.data}`}</p>;
}

function NextVisit() {
  const list = useSWR(apiKeysQueryKeys.list(), pending, { fallbackData: "Server list" });
  const detail = useSWR(apiKeysQueryKeys.detail("key_1"), pending, { fallbackData: "Server key" });
  return <p>{`${list.data} / ${detail.data}`}</p>;
}

describe("evictApiKeys", () => {
  it("drops the list's and the written key's cached answers, so the next mount shows its server seed", async () => {
    let mutate: ScopedMutator | undefined;
    // One root cache across both visits, as the app keeps its root SWRConfig mounted.
    const app = render(
      <FreshSWRCache>
        <EarlierVisit
          onMutate={(rootMutate) => {
            mutate = rootMutate;
          }}
        />
      </FreshSWRCache>
    );
    expect(await screen.findByText("List before the edit / Key before the edit")).toBeTruthy();
    app.rerender(<FreshSWRCache>{null}</FreshSWRCache>);

    await evictApiKeys(required(mutate), ["key_1"]);

    app.rerender(
      <FreshSWRCache>
        <NextVisit />
      </FreshSWRCache>
    );
    expect(screen.getByText("Server list / Server key")).toBeTruthy();
  });
});

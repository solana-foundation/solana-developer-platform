import { address } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { initializedAccounts } from "./accounts";
import { createVedaReadRpc } from "./rpc";

const requestSchema = z.object({
  id: z.string(),
  method: z.literal("getMultipleAccounts"),
  params: z.tuple([z.array(z.string()), z.unknown()]),
});

const TOKEN_ACCOUNT = address("SysvarRent111111111111111111111111111111111");
const DUSTED = address("SysvarC1ock11111111111111111111111111111111");
const ABSENT = address("Stake11111111111111111111111111111111111111");

afterEach(() => vi.unstubAllGlobals());

it("reports only program-owned accounts, so a dusted address still gets its create", async () => {
  const account = (owner: string) => ({
    data: ["", "base64"],
    executable: false,
    lamports: 1,
    owner,
    space: 0,
  });
  const fetchStub = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const { id, params } = requestSchema.parse(JSON.parse(String(init?.body)));
    expect(params[0]).toEqual([TOKEN_ACCOUNT, DUSTED, ABSENT]);
    const value = [
      account("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
      account("11111111111111111111111111111111"),
      null,
    ];
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } });
  });
  vi.stubGlobal("fetch", fetchStub);

  const found = await initializedAccounts(
    createVedaReadRpc("https://veda-accounts.invalid"),
    "confirmed",
    [TOKEN_ACCOUNT, DUSTED, ABSENT]
  );

  expect([...found]).toEqual([TOKEN_ACCOUNT]);
  expect(fetchStub).toHaveBeenCalledTimes(1);
});

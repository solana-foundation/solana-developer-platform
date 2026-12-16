import { PRIVY_SOLANA_CAIP2 } from "@sdp/types/custody-proposals";
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { aroundEach, expect, it, vi } from "vitest";
import { inClusterScope } from "#/test/cluster-scope";
import { privyProgramCall } from "./program-call";

aroundEach((run) => inClusterScope("devnet", run));
const wallet = {
  walletId: "test",
  privyOwnerId: "quorum",
  address: address("11111111111111111111111111111111"),
};
const other = address("So11111111111111111111111111111111111111112");
const id = "catx_00000000-0000-4000-8000-000000000000";
const ref = { by: "external_id", id, providerId: "intent", unsignedTransaction: "AAAA" } as const;
const caip2 = PRIVY_SOLANA_CAIP2.devnet;
const body = {
  method: "signAndSendTransaction",
  caip2,
  params: { transaction: ref.unsignedTransaction, encoding: "base64" },
  reference_id: id,
};
const result = {
  method: "signAndSendTransaction",
  data: { hash: "1".repeat(64), caip2, reference_id: id },
};
const intent = {
  intent_id: "intent",
  resource_id: "test",
  intent_type: "RPC",
  status: "executed",
  request_details: { method: "POST", body },
  action_result: { status_code: 200, response_body: result },
};
it("rejects substituted RPC terms, an unrelated signature and an incomplete execution result", async () => {
  for (const patch of [
    { intent_id: "another" },
    { resource_id: "other" },
    { intent_type: "TRANSFER" },
    {
      request_details: {
        method: "POST",
        body: { ...body, params: { ...body.params, transaction: "AAAB" } },
      },
    },
    {
      action_result: {
        status_code: 200,
        response_body: { ...result, data: { ...result.data, reference_id: "another" } },
      },
    },
    {
      action_result: {
        status_code: 200,
        response_body: {
          ...result,
          data: { ...result.data, caip2: PRIVY_SOLANA_CAIP2["mainnet-beta"] },
        },
      },
    },
    { action_result: null },
  ]) {
    const send = vi.fn(async () => ({ status: 200, body: { ...intent, ...patch } }));
    await expect(privyProgramCall.read(send, ref, wallet)).rejects.toThrow();
    expect(send).toHaveBeenCalledExactlyOnceWith({ method: "GET", path: "/intents/intent" });
  }
});
it("allows a refreshed blockhash while preserving the payer, instruction bytes and account privileges", () => {
  const build = (
    payer: Address = wallet.address,
    hash: Address = other,
    role: AccountRole = AccountRole.READONLY,
    data = 4
  ) =>
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash(hash), lastValidBlockHeight: 123n },
          m
        ),
      (m) =>
        appendTransactionMessageInstruction(
          {
            programAddress: wallet.address,
            accounts: [{ address: other, role }],
            data: new Uint8Array([data]),
          },
          m
        )
    );
  const requested = build(wallet.address, wallet.address);
  expect(privyProgramCall.verifyExecution(requested, build())).toEqual({ kind: "matched" });
  for (const changed of [
    build(other),
    build(wallet.address, other, AccountRole.WRITABLE),
    build(wallet.address, other, AccountRole.READONLY, 8),
  ]) {
    expect(privyProgramCall.verifyExecution(requested, changed).kind).toBe("instruction_mismatch");
  }
});

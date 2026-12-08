import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  AccountRole,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { type ProviderCallFailure, UnattributedCallError } from "#/outcome";
import type { ProviderResponse } from "#/provider";
import { privyProvider } from "#/providers/privy/definition";
import { privySignedTransactionAnswer } from "#/test/privy-answers";

const walletKeys = await generateKeyPair();
const wallet = await getAddressFromPublicKey(walletKeys.publicKey);
const payerKeys = await generateKeyPair();
const payer = await getAddressFromPublicKey(payerKeys.publicKey);

const paidByPayer = pipe(
  createTransactionMessage({ version: 0 }),
  (message) => setTransactionMessageFeePayer(payer, message),
  (message) =>
    setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n },
      message
    )
);
// The wallet signs beside the fee payer, so the answer carries a signature that is not the wallet's.
const transaction = compileTransaction(
  appendTransactionMessageInstruction(
    {
      programAddress: MEMO_PROGRAM_ADDRESS,
      accounts: [{ address: wallet, role: AccountRole.READONLY_SIGNER }],
      data: new TextEncoder().encode("privy definition"),
    },
    paidByPayer
  )
);
const walletSignature = await signBytes(walletKeys.privateKey, transaction.messageBytes);
const payerSignature = await signBytes(payerKeys.privateKey, transaction.messageBytes);

function signAgainst(response: ProviderResponse) {
  return privyProvider.sign(async () => response, {
    wallet: { walletId: "wallet-1", address: wallet },
    transaction,
  });
}

describe("privyProvider.sign", () => {
  it("takes only the wallet's signature out of the signed transaction Privy returns", async () => {
    const body = privySignedTransactionAnswer(transaction, {
      [payer]: payerSignature,
      [wallet]: walletSignature,
    });

    await expect(signAgainst({ status: 200, body })).resolves.toEqual({
      phase: "signed",
      signature: walletSignature,
      providerStatus: "signed",
    });
  });

  it("reads a signed transaction answer that leaves out the optional encoding", async () => {
    const { method, data } = privySignedTransactionAnswer(transaction, {
      [wallet]: walletSignature,
    });
    const body = { method, data: { signed_transaction: data.signed_transaction } };

    await expect(signAgainst({ status: 200, body })).resolves.toEqual({
      phase: "signed",
      signature: walletSignature,
      providerStatus: "signed",
    });
  });

  it("reads Privy's policy_violation code on a refusal as a policy failure", async () => {
    const body = { code: "policy_violation", error: "Denied by the wallet's policy" };

    await expect(signAgainst({ status: 400, body })).resolves.toEqual({
      phase: "failed",
      reason: "policy",
      providerStatus: "policy_violation",
    });
  });

  it.each<[string, ProviderResponse, ProviderCallFailure]>([
    ["a credential refusal", { status: 401, body: { code: "invalid_credentials" } }, "credential"],
    [
      "the code only in the error text",
      { status: 400, body: { error: "policy_violation" } },
      "rejected",
    ],
    ["a nested code", { status: 400, body: { error: { code: "policy_violation" } } }, "rejected"],
    [
      "the code on a success status",
      { status: 200, body: { code: "policy_violation" } },
      "unreadable_answer",
    ],
    [
      "a signed transaction without the wallet's slot",
      {
        status: 200,
        body: privySignedTransactionAnswer(compileTransaction(paidByPayer), {
          [payer]: payerSignature,
        }),
      },
      "unreadable_answer",
    ],
  ])("ends the call without a verdict on %s", async (_case, response, kind) => {
    const signing = signAgainst(response);

    await expect(signing).rejects.toBeInstanceOf(UnattributedCallError);
    await expect(signing).rejects.toMatchObject({ fault: { kind }, httpStatus: response.status });
  });
});

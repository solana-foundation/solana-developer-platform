import { SigningError } from "@sdp/custody/signing";
import {
  assertIsMessageModifyingSigner,
  assertIsMessagePartialSigner,
  assertIsTransactionModifyingSigner,
  assertIsTransactionPartialSigner,
  assertIsTransactionSendingSigner,
  generateKeyPairSigner,
  type MessageModifyingSigner,
  type MessagePartialSigner,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
  type TransactionSendingSigner,
  type TransactionSigner,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { keychainTestSigner } from "@/test/helpers/custody-signer";

const admitAll = async (): Promise<void> => {};

function signTransactions(signer: TransactionSigner) {
  assertIsTransactionPartialSigner(signer);
  return signer.signTransactions([]);
}

function modifyAndSignTransactions(signer: TransactionSigner) {
  assertIsTransactionModifyingSigner(signer);
  return signer.modifyAndSignTransactions([]);
}

function signAndSendTransactions(signer: TransactionSigner) {
  assertIsTransactionSendingSigner(signer);
  return signer.signAndSendTransactions([]);
}

function signMessages(signer: TransactionSigner) {
  assertIsMessagePartialSigner(signer);
  return signer.signMessages([]);
}

function modifyAndSignMessages(signer: TransactionSigner) {
  assertIsMessageModifyingSigner(signer);
  return signer.modifyAndSignMessages([]);
}

const SIGNING_KINDS = [
  ["signTransactions", signTransactions],
  ["modifyAndSignTransactions", modifyAndSignTransactions],
  ["signAndSendTransactions", signAndSendTransactions],
  ["signMessages", signMessages],
  ["modifyAndSignMessages", modifyAndSignMessages],
] as const;

/** A provider signer offering every signing kind, each answering with `sign`. */
async function everyKindSigner(
  sign: () => Promise<never>
): Promise<
  TransactionPartialSigner &
    TransactionModifyingSigner &
    TransactionSendingSigner &
    MessagePartialSigner &
    MessageModifyingSigner
> {
  const { address } = await generateKeyPairSigner();
  return {
    address,
    signTransactions: sign,
    modifyAndSignTransactions: sign,
    signAndSendTransactions: sign,
    signMessages: sign,
    modifyAndSignMessages: sign,
  };
}

const rejectWith = (error: Error) => async (): Promise<never> => {
  throw error;
};

describe("keychainSigner", () => {
  it("offers exactly the real signer's signing kinds, so the kit guards classify it the same", async () => {
    const signer = await generateKeyPairSigner();

    const admitted = await keychainTestSigner(signer, "privy", admitAll);

    expect(admitted.address).toBe(signer.address);
    expect(Object.keys(admitted).sort()).toEqual(["address", "signMessages", "signTransactions"]);
  });

  it.each(SIGNING_KINDS)(
    "admits only when asked to %s, and a refused admission never reaches the provider",
    async (_kind, sign) => {
      const provider = vi.fn(rejectWith(new Error("provider reached")));
      const refusal = new Error("admission refused");
      const admit = vi.fn(rejectWith(refusal));
      const signer = await keychainTestSigner(await everyKindSigner(provider), "privy", admit);
      expect(admit).not.toHaveBeenCalled();

      await expect(sign(signer)).rejects.toBe(refusal);

      expect(admit).toHaveBeenCalledOnce();
      expect(provider).not.toHaveBeenCalled();
    }
  );

  it.each(SIGNING_KINDS)(
    "raises a policy refusal from %s as CUSTODY_POLICY_REFUSED, keeping the refusal as its cause",
    async (_kind, sign) => {
      const refusal = new SigningError("Private provider failure details", "POLICY_REFUSED");
      const signer = await keychainTestSigner(
        await everyKindSigner(rejectWith(refusal)),
        "privy",
        admitAll
      );

      const error = await sign(signer).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({
        code: "CUSTODY_POLICY_REFUSED",
        statusCode: 422,
        message:
          "Privy blocked signing due to a wallet policy. Review the policy in Privy or adjust the request.",
        cause: refusal,
      });
    }
  );

  it.each([
    ["fireblocks", "Fireblocks"],
    ["turnkey", "Turnkey"],
  ] as const)("names %s as the provider whose policy refused", async (provider, label) => {
    const refusal = new SigningError("Private provider failure details", "POLICY_REFUSED");
    const signer = await keychainTestSigner(
      await everyKindSigner(rejectWith(refusal)),
      provider,
      admitAll
    );

    await expect(signTransactions(signer)).rejects.toMatchObject({
      code: "CUSTODY_POLICY_REFUSED",
      message: `${label} blocked signing due to a wallet policy. Review the policy in ${label} or adjust the request.`,
    });
  });

  it("rethrows any other signing failure unchanged", async () => {
    const unavailable = new SigningError("Privy unreachable", "NETWORK_ERROR");
    const signer = await keychainTestSigner(
      await everyKindSigner(rejectWith(unavailable)),
      "privy",
      admitAll
    );

    await expect(signTransactions(signer)).rejects.toBe(unavailable);
  });
});

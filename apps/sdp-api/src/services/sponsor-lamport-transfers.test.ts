import { buildTransactionMessage } from "@sdp/solana/transaction-message";
import {
  AccountRole,
  type Address,
  address,
  type Blockhash,
  compileTransaction,
  createNoopSigner,
  type Instruction,
  lamports,
} from "@solana/kit";
import {
  getTransferSolInstruction,
  getTransferSolWithSeedInstruction,
} from "@solana-program/system";
import { describe, expect, it } from "vitest";
import {
  assertSponsorLamportTransfers,
  SPONSOR_PREFUND_MAX_LAMPORTS,
} from "./sponsor-lamport-transfers";

const SPONSOR = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const OWNER = address("CXk2AMBfi3TwaEL2468s6zP8xq9NxTXjp9gjMgzeUynM");
const STRANGER = address("4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7");
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function prefund(amount: bigint, destination: Address = OWNER): Instruction {
  return getTransferSolInstruction({
    source: createNoopSigner(SPONSOR),
    destination,
    amount: lamports(amount),
  });
}

/** The owner signs in every Earn plan; a memo it signs keeps it in the signer set. */
const ownerSigns: Instruction = {
  programAddress: MEMO,
  accounts: [{ address: OWNER, role: AccountRole.READONLY_SIGNER }],
  data: new Uint8Array([104, 105]),
};

function transaction(...instructions: Instruction[]) {
  return versioned(0, ...instructions);
}

function versioned(version: 0 | 1, ...instructions: Instruction[]) {
  return compileTransaction(
    buildTransactionMessage({
      feePayer: SPONSOR,
      lifetime: {
        blockhash: "11111111111111111111111111111111" as Blockhash,
        lastValidBlockHeight: 1n,
      },
      instructions,
      version,
    })
  );
}

describe("assertSponsorLamportTransfers", () => {
  it("admits one capped prefund to the owner on a prefunding movement", () => {
    for (const movement of ["earn.deposit", "earn.queued_withdraw_request"] as const) {
      expect(() =>
        assertSponsorLamportTransfers({
          transaction: transaction(prefund(SPONSOR_PREFUND_MAX_LAMPORTS), ownerSigns),
          sponsor: SPONSOR,
          movement,
        })
      ).not.toThrow();
    }
  });

  it("admits a plan with no transfer from the sponsor on any movement", () => {
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(ownerSigns),
        sponsor: SPONSOR,
        movement: "payments.transfer",
      })
    ).not.toThrow();
  });

  it("refuses a prefund over the cap", () => {
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(prefund(SPONSOR_PREFUND_MAX_LAMPORTS + 1n), ownerSigns),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).toThrow(/exceeds the prefund cap/);
  });

  it("reads v1 messages, whose instructions compile apart from their payloads", () => {
    const v1 = (amount: bigint) => versioned(1, prefund(amount), ownerSigns);
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: v1(SPONSOR_PREFUND_MAX_LAMPORTS),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).not.toThrow();
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: v1(SPONSOR_PREFUND_MAX_LAMPORTS + 1n),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).toThrow(/exceeds the prefund cap/);
  });

  it("refuses a transfer on a movement that never prefunds", () => {
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(prefund(1_000n), ownerSigns),
        sponsor: SPONSOR,
        movement: "earn.withdraw",
      })
    ).toThrow(/cannot carry a transfer/);
  });

  it("refuses a transfer to an account that does not sign", () => {
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(prefund(1_000n, STRANGER), ownerSigns),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).toThrow(/signer of the transaction/);
  });

  it("refuses a second transfer even when each is under the cap", () => {
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(prefund(1_000n), prefund(1_000n), ownerSigns),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).toThrow(/more than one transfer/);
  });

  it("refuses a seeded transfer the sponsor bases", () => {
    const seeded = getTransferSolWithSeedInstruction({
      source: STRANGER,
      baseAccount: createNoopSigner(SPONSOR),
      destination: OWNER,
      amount: 1_000n,
      fromSeed: "seed",
      fromOwner: SPONSOR,
    });
    expect(() =>
      assertSponsorLamportTransfers({
        transaction: transaction(seeded, ownerSigns),
        sponsor: SPONSOR,
        movement: "earn.deposit",
      })
    ).toThrow(/seeded transfer/);
  });
});

import { runInClusterScope } from "@sdp/rpc/scope";
import {
  AccountRole,
  address,
  addSignersToTransactionMessage,
  appendTransactionMessageInstruction,
  blockhash,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as executionMode from "@/services/custody/execution-mode";
import { spyOnCustodySigner } from "@/test/helpers/custody-runtime-targets";
import { env } from "@/test/helpers/env";
import {
  type PreparedStrategySigningTarget,
  signPreparedStrategyTransaction,
  sponsorPreparedStrategyTransaction,
} from "./strategy-transactions.service";
import { verifySignedWalletTransaction } from "./vault-wallet.service";

const resolveSigner = spyOnCustodySigner();

const scope = {
  organizationId: "org_signing",
  projectId: "prj_signing",
  custodyWalletId: "wallet",
};

async function preparedProviderTransaction(owner: string): Promise<PreparedStrategySigningTarget> {
  const protocol = await generateKeyPairSigner();
  const message = appendTransactionMessageInstruction(
    {
      programAddress: address("11111111111111111111111111111111"),
      accounts: [
        { address: address(owner), role: AccountRole.READONLY_SIGNER },
        { address: protocol.address, role: AccountRole.READONLY_SIGNER },
      ],
      data: Uint8Array.of(1),
    },
    setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: blockhash("29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2"),
        lastValidBlockHeight: 999n,
      },
      setTransactionMessageFeePayer(address(owner), createTransactionMessage({ version: 0 }))
    )
  );
  const transaction = await partiallySignTransactionMessageWithSigners(
    addSignersToTransactionMessage([protocol], message)
  );
  return {
    id: "prepared_strategy_transaction",
    owner_address: owner,
    provider: "plume",
    vault_address: "vault",
    unsigned_transaction: Buffer.from(getTransactionEncoder().encode(transaction)).toString(
      "base64"
    ),
    last_valid_block_height: "999",
    fee_mode: "wallet",
    fee_payer: null,
    movement: "earn.withdraw",
    swapFundedDeposit: false,
  };
}

beforeEach(() => {
  resolveSigner.mockReset();
  // This unit suite uses a synchronous custody signer without a database wallet fixture.
  vi.spyOn(executionMode, "custodyWalletExecutionProfile").mockResolvedValue({ mode: "sync" });
});
afterEach(() => vi.mocked(executionMode.custodyWalletExecutionProfile).mockRestore());

describe("prepared strategy custody signing", () => {
  it.each([
    { provider: "plume", movement: "earn.withdraw", swapFundedDeposit: false },
    { provider: "kamino", movement: "earn.deposit", swapFundedDeposit: true },
    { provider: "jupiter_lend", movement: "earn.deposit", swapFundedDeposit: true },
    { provider: "jupiter_lend", movement: "earn.withdraw", swapFundedDeposit: false },
  ] as const)("refuses unapproved $provider $movement before sponsor signing", async (path) => {
    const owner = await generateKeyPairSigner();
    const built = await preparedProviderTransaction(owner.address);
    const windowEnv = {
      ...env,
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: String(path.swapFundedDeposit),
      // Leaving the other provider enabled must not authorize this signature.
      EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: String(path.provider === "kamino"),
      EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: String(path.provider === "jupiter_lend"),
      KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
    };

    await expect(
      runInClusterScope({ projectId: scope.projectId, environment: "production" }, () =>
        sponsorPreparedStrategyTransaction(
          windowEnv,
          scope,
          { ...built, ...path, fee_mode: "sponsored", fee_payer: owner.address },
          built.unsigned_transaction
        )
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Prepared strategy sponsorship changed; refresh before signing",
    });
  });

  it("signs the exact prepared message while preserving every provider signature", async () => {
    const owner = await generateKeyPairSigner();
    resolveSigner.mockResolvedValue(owner);
    const built = await preparedProviderTransaction(owner.address);
    const signed = await signPreparedStrategyTransaction(env, scope, built);
    const before = getTransactionDecoder().decode(
      Buffer.from(built.unsigned_transaction, "base64")
    );
    const after = getTransactionDecoder().decode(Buffer.from(signed, "base64"));

    expect(after.messageBytes).toEqual(before.messageBytes);
    for (const [signer, signature] of Object.entries(before.signatures)) {
      if (signature !== null) expect(after.signatures[address(signer)]).toEqual(signature);
    }
    expect(after.signatures[owner.address]).not.toBeNull();
    await expect(verifySignedWalletTransaction(built, signed)).resolves.toMatchObject({
      signedTransactionBase64: signed,
    });
    expect(resolveSigner).toHaveBeenCalledWith(scope, "earn.withdraw");
  });

  it("refuses a custody wallet whose resolved owner no longer matches preparation", async () => {
    const [owner, other] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
    resolveSigner.mockResolvedValue(other);
    await expect(
      signPreparedStrategyTransaction(env, scope, await preparedProviderTransaction(owner.address))
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("keeps owner-address signing outside SDP", async () => {
    const owner = await generateKeyPairSigner();
    await expect(
      signPreparedStrategyTransaction(
        env,
        { ...scope, custodyWalletId: null },
        await preparedProviderTransaction(owner.address)
      )
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(resolveSigner).not.toHaveBeenCalled();
  });
});

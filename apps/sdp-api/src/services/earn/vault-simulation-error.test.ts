import { describe, expect, it } from "vitest";
import { describeVaultSimulationError, rawSimulationDetails } from "./vault-simulation-error";

const walletPays = { kind: "wallet-pays" } as const;
const sponsored = { kind: "sponsored" } as const;
const partnerFeePayer = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const callerProvided = { kind: "caller-provided", feePayer: partnerFeePayer } as const;

describe("describeVaultSimulationError", () => {
  it.each([walletPays, { kind: "provider-executed" } as const, callerProvided])(
    "identifies the SOL payer for $kind",
    (fee) => {
      const payer =
        fee.kind === "caller-provided"
          ? { payer: "feePayer", feePayer: partnerFeePayer }
          : { payer: "owner" };
      for (const error of [
        "AccountNotFound",
        "InsufficientFundsForFee",
        "InvalidAccountForFee",
        { InsufficientFundsForRent: { account_index: 0 } },
      ]) {
        expect(describeVaultSimulationError(error, fee).refusal).toEqual({
          reason: "insufficient_sol",
          ...payer,
        });
        expect(describeVaultSimulationError(error, sponsored)).toMatchObject({ fault: "sponsor" });
        expect(describeVaultSimulationError(error, sponsored).refusal).toBeUndefined();
      }
    }
  );

  it.each([
    { InsufficientFundsForRent: { account_index: 3 } },
    { InstructionError: [0, { Custom: 3012 }] },
    { InstructionError: [0, { Custom: 1 }] },
  ])("does not guess a funding reason for %j", (error) => {
    expect(describeVaultSimulationError(error, walletPays).refusal).toBeUndefined();
  });

  it.each([
    ["VaultDepositCapReached", 7062],
    ["DepositExceedsCap", 6050],
  ] as const)("recognizes %s when capacity changes after quoting", (name, code) => {
    const log = `Program log: AnchorError occurred. Error Code: ${name}. Error Number: ${code}. Error Message: Deposit cap exceeded.`;
    const error = { InstructionError: [0, { Custom: code }] };
    expect(describeVaultSimulationError(error, walletPays, [log]).refusal).toEqual({
      reason: "deposit_limit_exceeded",
    });
    expect(describeVaultSimulationError(error, walletPays, []).refusal).toBeUndefined();
  });

  it("tells a wallet-pays customer their wallet has no SOL on AccountNotFound", () => {
    const { message, fault, raw } = describeVaultSimulationError("AccountNotFound", walletPays);
    expect(message).toContain("the wallet holds no SOL");
    expect(message).toContain("network fee");
    // The raw variant rides BESIDE the prose in the old quoted-JSON form, so
    // saved log greps still hit and a customer never reads it in a modal.
    expect(message).not.toContain("AccountNotFound");
    expect(raw).toBe('"AccountNotFound"');
    expect(fault).toBe("caller");
  });

  it("blames the sponsor, not the wallet, and marks the fault as SDP's", () => {
    const { message, fault } = describeVaultSimulationError("AccountNotFound", sponsored);
    expect(message).toContain("SDP's fee sponsor holds no SOL");
    expect(message).toContain("not with the wallet");
    expect(message).not.toContain("Send SOL to the wallet");
    expect(fault).toBe("sponsor");
  });

  it("uses neutral fee-payer wording when the fee mode is unknown", () => {
    const { message, fault, refusal } = describeVaultSimulationError("AccountNotFound");
    expect(refusal).toEqual({ reason: "insufficient_sol" });
    expect(message).toContain("the fee payer holds no SOL");
    expect(fault).toBe("caller");
  });

  it("names the caller-provided fee payer and keeps the fault with the caller", () => {
    const { message, fault } = describeVaultSimulationError("AccountNotFound", callerProvided);
    // The partner's wallet is short, and the prose must say WHICH wallet:
    // "send SOL to the wallet" would misdirect the end user.
    expect(message).toContain(`the provided fee payer (${partnerFeePayer}) holds no SOL`);
    expect(message).toContain("Fund the fee payer and retry.");
    expect(message).not.toContain("Send SOL to the wallet");
    expect(fault).toBe("caller");
  });

  it("maps InsufficientFundsForFee per fee mode", () => {
    const wallet = describeVaultSimulationError("InsufficientFundsForFee", walletPays);
    expect(wallet.message).toContain("the wallet does not hold enough SOL");
    expect(wallet.fault).toBe("caller");
    const sponsor = describeVaultSimulationError("InsufficientFundsForFee", sponsored);
    expect(sponsor.message).toContain("SDP's fee sponsor does not hold enough SOL");
    expect(sponsor.fault).toBe("sponsor");
  });

  it("maps InvalidAccountForFee per fee mode without guessing its cause", () => {
    // solana-core 4.5 (devnet) answers an unfunded fee payer with this variant,
    // older runtimes a non-system payer: the copy must hold for both.
    const wallet = describeVaultSimulationError("InvalidAccountForFee", walletPays);
    expect(wallet.message).toBe(
      "the wallet cannot pay the network fee. Check that the fee payer is a signing wallet and has enough SOL for fees. Then try again."
    );
    expect(wallet.raw).toBe('"InvalidAccountForFee"');
    expect(wallet.fault).toBe("caller");

    const sponsor = describeVaultSimulationError("InvalidAccountForFee", sponsored);
    expect(sponsor.message).toContain("SDP's fee sponsor cannot pay the network fee");
    expect(sponsor.message).not.toContain("Send SOL to the wallet");
    expect(sponsor.fault).toBe("sponsor");
    expect(sponsor.sponsorCause).toBe("balance");

    const partner = describeVaultSimulationError("InvalidAccountForFee", callerProvided);
    expect(partner.message).toContain(
      `the provided fee payer (${partnerFeePayer}) cannot pay the network fee`
    );
    expect(partner.message).toContain(
      "Check that the fee payer is a signing wallet and has enough SOL for fees. Then try again."
    );
    expect(partner.fault).toBe("caller");

    const neutral = describeVaultSimulationError("InvalidAccountForFee");
    expect(neutral.message).toContain("the fee payer cannot pay the network fee");
    expect(neutral.fault).toBe("caller");
  });

  it("describes an InstructionError with a custom program code", () => {
    const { message, fault, raw } = describeVaultSimulationError(
      { InstructionError: [1, { Custom: 6001 }] },
      walletPays
    );
    expect(message).toContain("instruction at index 1 was rejected");
    expect(message).toContain("error code 6001");
    expect(message).not.toContain("InstructionError");
    expect(raw).toBe('{"InstructionError":[1,{"Custom":6001}]}');
    expect(fault).toBe("caller");
  });

  describe("custom program codes", () => {
    it("names Anchor 101 as an instruction the deployed program does not have", () => {
      // The smoky Kamino deposit of 2026-09-18: klend-sdk emitted
      // `deposit_with_min_shares_out` to the devnet kvault build, which predates
      // it. "Error code 101" told the customer nothing; this does.
      const { message, fault } = describeVaultSimulationError(
        { InstructionError: ["1", { Custom: "101" }] },
        walletPays
      );
      // Stringified index and code, as the RPC actually delivered them.
      expect(message).toContain("instruction at index 1 was rejected");
      expect(message).toContain("does not recognize this instruction");
      expect(message).toContain("older build than this integration expects");
      expect(message).toContain("Anchor InstructionFallbackNotFound, code 101");
      expect(message).not.toContain("{");
      expect(fault).toBe("caller");
    });

    it("keeps the older-build diagnosis to 101; other instruction codes get their own message", () => {
      // 102 is the instruction DATA failing to deserialize, not a missing
      // instruction: sending a customer to "the program is too old" would be wrong.
      const { message } = describeVaultSimulationError(
        { InstructionError: [0, { Custom: 102 }] },
        walletPays
      );
      expect(message).toContain("could not read this instruction");
      expect(message).toContain("could not deserialize the given instruction");
      expect(message).toContain("Anchor InstructionDidNotDeserialize, code 102");
      expect(message).not.toContain("older build");
    });

    it("phrases an Anchor constraint failure as the program's constraints", () => {
      const { message } = describeVaultSimulationError(
        { InstructionError: [0, { Custom: 2006 }] },
        walletPays
      );
      expect(message).toContain("account constraints rejected the transaction");
      expect(message).toContain("A seeds constraint was violated");
      expect(message).toContain("Anchor ConstraintSeeds, code 2006");
    });

    it("phrases an Anchor account failure as a rejected account", () => {
      const { message } = describeVaultSimulationError(
        { InstructionError: [0, { Custom: 3012 }] },
        walletPays
      );
      expect(message).toContain("rejected an account it was given");
      expect(message).toContain("expected this account to be already initialized");
      expect(message).toContain("Anchor AccountNotInitialized, code 3012");
    });

    it.each([
      ["DepositAmountBelowMinimum", 7026, "This deposit is below the vault minimum."],
      [
        "WithdrawAmountBelowMinimum",
        7004,
        "This withdrawal doesn’t meet the vault minimum. Try a different amount.",
      ],
      [
        "WithdrawAmountLessThanWithdrawalPenalty",
        7049,
        "Nothing remains after fees. Try a larger amount.",
      ],
      ["CannotWithdrawZeroLamports", 7050, "This withdrawal rounds to zero. Try a larger amount."],
    ] as const)("keeps %s actionable when the quote goes stale", (name, code, message) => {
      const error = { InstructionError: [1, { Custom: code }] };
      expect(
        describeVaultSimulationError(error, walletPays, [
          `Program log: AnchorError thrown in programs/kvault/src/operations/vault_operations.rs:325. Error Code: ${name}. Error Number: ${code}. Error Message: Amount below minimum.`,
        ])
      ).toEqual({
        message,
        standalone: true,
        raw: JSON.stringify(error),
        fault: "caller",
        refusal: { reason: "provider_refused" },
      });
    });

    it("reads a provider-defined code from the program's own AnchorError log line", () => {
      const { message } = describeVaultSimulationError(
        { InstructionError: [1, { Custom: 6000 }] },
        walletPays,
        [
          "Program devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY invoke [1]",
          "Program log: AnchorError occurred. Error Code: SlippageExceeded. " +
            "Error Number: 6000. Error Message: Slippage tolerance exceeded.",
          "Program devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY failed: custom program error: 0x1770",
        ]
      );
      expect(message).toContain("the program refused it: Slippage tolerance exceeded");
      expect(message).toContain("SlippageExceeded, code 6000");
    });

    it("accepts the other AnchorError line prefixes", () => {
      const thrown = describeVaultSimulationError(
        { InstructionError: [0, { Custom: 6005 }] },
        walletPays,
        [
          "Program log: AnchorError thrown in programs/kvault/src/lib.rs:412. Error Code: DepositAmountsZero. " +
            "Error Number: 6005. Error Message: Deposit amount is zero.",
        ]
      );
      expect(thrown.message).toContain("the program refused it: Deposit amount is zero");
      const caused = describeVaultSimulationError(
        { InstructionError: [0, { Custom: 6010 }] },
        walletPays,
        [
          "Program log: AnchorError caused by account: user_shares_ata. Error Code: SharesAtaMissing. " +
            "Error Number: 6010. Error Message: Shares ATA missing.",
        ]
      );
      expect(caused.message).toContain(
        "the program refused it: Shares ATA missing (SharesAtaMissing, code 6010)"
      );
    });

    it("ignores an AnchorError log for a DIFFERENT code than the one that failed", () => {
      const { message } = describeVaultSimulationError(
        { InstructionError: [1, { Custom: 6001 }] },
        walletPays,
        [
          "Program log: AnchorError occurred. Error Code: SlippageExceeded. " +
            "Error Number: 6000. Error Message: Slippage tolerance exceeded.",
        ]
      );
      expect(message).toContain("error code 6001");
      expect(message).not.toContain("Slippage");
    });
  });

  it("describes known InstructionError string variants in plain words", () => {
    const { message } = describeVaultSimulationError(
      { InstructionError: [0, "InsufficientFunds"] },
      walletPays
    );
    expect(message).toContain("an account did not hold enough funds");
  });

  it.each([255, 255n, "255"])("accepts instruction index %s at the byte limit", (index) => {
    const { message } = describeVaultSimulationError({
      InstructionError: [index, { Custom: "4294967295" }],
    });
    expect(message).toBe(
      "instruction at index 255 was rejected: the program rejected it with error code 4294967295"
    );
  });

  it.each([-1, 1.5, 256, 256n, "256", "1e2", "1.5", "", null, false, {}])(
    "keeps an invalid instruction index %s out of the message",
    (index) => {
      const { message, raw } = describeVaultSimulationError({
        InstructionError: [index, { Custom: 7026 }],
      });
      expect(message).toBe("an instruction was rejected");
      expect(raw).toContain("InstructionError");
    }
  );

  it("does not interpret an out-of-range program code", () => {
    const { message } = describeVaultSimulationError({
      InstructionError: [1, { Custom: "4294967296" }],
    });
    expect(message).toBe("an instruction was rejected");
  });

  it("describes a legacy Borsh error after parsing its index", () => {
    const { message } = describeVaultSimulationError({
      InstructionError: ["2", { BorshIoError: "invalid input" }],
    });
    expect(message).toBe(
      "instruction at index 2 was rejected: the program could not decode its input (invalid input)"
    );
  });

  it("does not resolve prototype keys as InstructionError details", () => {
    const { message } = describeVaultSimulationError(
      { InstructionError: [0, "constructor"] },
      walletPays
    );
    expect(message).toContain("it failed with constructor");
  });

  it("phrases unknown string variants as a failure, noun or verb alike", () => {
    const noun = describeVaultSimulationError("AccountInUse", walletPays);
    expect(noun.message).toContain('the transaction failed with "account in use"');
    expect(noun.message).not.toContain('("AccountInUse")');
    expect(noun.raw).toBe('"AccountInUse"');
    const verb = describeVaultSimulationError("WouldExceedMaxAccountCostLimit", walletPays);
    expect(verb.message).toContain(
      'the transaction failed with "would exceed max account cost limit"'
    );
  });

  it("describes InsufficientFundsForRent with the account index", () => {
    const { message } = describeVaultSimulationError(
      { InsufficientFundsForRent: { account_index: 3 } },
      walletPays
    );
    expect(message).toContain("the account at index 3");
    expect(message).toContain("rent-exempt minimum");
  });

  it("falls back to raw JSON when InsufficientFundsForRent has no usable index", () => {
    expect(describeVaultSimulationError({ InsufficientFundsForRent: {} }, walletPays).message).toBe(
      '{"InsufficientFundsForRent":{}}'
    );
    expect(
      describeVaultSimulationError({ InsufficientFundsForRent: [3] }, walletPays).message
    ).toBe('{"InsufficientFundsForRent":[3]}');
  });

  it("falls back to raw JSON for unrecognized shapes", () => {
    expect(describeVaultSimulationError({ SomethingNew: [1, 2] }, walletPays).message).toBe(
      '{"SomethingNew":[1,2]}'
    );
  });

  it("survives bigints and non-JSON values in the raw variant", () => {
    const { message } = describeVaultSimulationError(
      { InstructionError: [0n, { Custom: 42n }] },
      walletPays
    );
    expect(message).toContain("instruction at index 0 was rejected");
    expect(message).toContain("error code 42");
    expect(describeVaultSimulationError(undefined, walletPays).message).toBe("undefined");
  });

  it("caps the raw payload", () => {
    const { message } = describeVaultSimulationError({ Huge: "x".repeat(5000) }, walletPays);
    expect(message.length).toBeLessThanOrEqual(2000);
  });
});

describe("log-refined instruction failures", () => {
  const custom1 = { InstructionError: [0, { Custom: 1 }] };
  // The exact simulation tail smoky produced for the SOL-less Veda deposit
  // (2026-09-02): the variant alone says only `Custom: 1`.
  const rentLogs = [
    "Program ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL invoke [1]",
    "Program 11111111111111111111111111111111 invoke [2]",
    "Transfer: insufficient lamports 0, need 1918899",
    "Program 11111111111111111111111111111111 failed: custom program error: 0x1",
    "Program ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL failed: custom program error: 0x1",
  ];

  it("names the rent shortfall and the fix for a wallet-pays caller", () => {
    const { message, fault, raw } = describeVaultSimulationError(custom1, walletPays, rentLogs);
    expect(message).toContain("does not hold enough SOL to create a token account");
    expect(message).toContain("0.001918899 more SOL");
    expect(message).toContain("Send SOL to the wallet and retry.");
    // Raw variant retained beside the prose so saved log greps still hit.
    expect(message).not.toContain("InstructionError");
    expect(raw).toBe('{"InstructionError":[0,{"Custom":1}]}');
    expect(fault).toBe("caller");
  });

  it("blames the sponsor for an ATA-create rent shortfall under sponsorship", () => {
    const { message, fault, sponsorCause } = describeVaultSimulationError(
      custom1,
      sponsored,
      rentLogs
    );
    expect(message).toContain("SDP's fee sponsor could not fund the rent");
    expect(message).toContain("not with the wallet");
    expect(message).not.toContain("Send SOL to the wallet");
    expect(fault).toBe("sponsor");
    expect(sponsorCause).toBe("balance");
  });

  // The tail smoky produced AFTER the ATA swap shipped (2026-09-02): the
  // vault program itself creating the depositor's AllowedUser record and
  // charging the zero-SOL SIGNER for it. The sponsor's balance is fine here;
  // the plan failed to pre-fund the wallet. The two must not share a
  // verdict, because "sponsor balance" sends operators refilling a healthy
  // wallet while "retry shortly" promises customers a fix that never comes.
  const programRentLogs = [
    "Program ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J invoke [1]",
    "Program log: Instruction: Deposit",
    "Program 11111111111111111111111111111111 invoke [2]",
    "Transfer: insufficient lamports 0, need 1171605",
    "Program 11111111111111111111111111111111 failed: custom program error: 0x1",
    "Program ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J failed: custom program error: 0x1",
  ];

  it("calls an in-program rent shortfall under sponsorship a missing prefund, not sponsor balance", () => {
    const { message, fault, sponsorCause } = describeVaultSimulationError(
      custom1,
      sponsored,
      programRentLogs
    );
    expect(message).toContain("did not pre-fund the wallet");
    expect(message).toContain("0.001171605 SOL short");
    expect(message).toContain("not the sponsor's balance");
    expect(message).not.toContain("fee sponsor could not fund");
    expect(fault).toBe("sponsor");
    expect(sponsorCause).toBe("prefund");
  });

  // The prefund transfer itself is a TOP-LEVEL System instruction whose
  // source is the SPONSOR. A short sponsor there is a refillable balance
  // problem: labelling it a plan defect would tell operators the plan is
  // broken while the actual fix is the same refill as any broke fee payer.
  it("treats a shortfall in the plan's own prefund transfer as sponsor balance", () => {
    const prefundLogs = [
      "Program 11111111111111111111111111111111 invoke [1]",
      "Transfer: insufficient lamports 500000, need 1287600",
      "Program 11111111111111111111111111111111 failed: custom program error: 0x1",
    ];
    const { message, fault, sponsorCause } = describeVaultSimulationError(
      custom1,
      sponsored,
      prefundLogs
    );
    expect(message).toContain("SDP's fee sponsor could not fund the rent");
    expect(message).not.toContain("did not pre-fund");
    expect(fault).toBe("sponsor");
    expect(sponsorCause).toBe("balance");
  });

  it("tells a wallet-pays caller about the program-created account in its own terms", () => {
    const { message, fault } = describeVaultSimulationError(custom1, walletPays, programRentLogs);
    expect(message).toContain(
      "does not hold enough SOL to fund an account the vault program creates on first use"
    );
    expect(message).toContain("Send SOL to the wallet and retry.");
    expect(fault).toBe("caller");
  });

  it("stays neutral about the created account when no top-level frame is in the logs", () => {
    const truncated = ["Transfer: insufficient lamports 0, need 1171605"];
    const sponsor = describeVaultSimulationError(custom1, sponsored, truncated);
    expect(sponsor.message).toContain("an account this transaction creates");
    expect(sponsor.fault).toBe("sponsor");
    expect(sponsor.sponsorCause).toBe("balance");
    const wallet = describeVaultSimulationError(custom1, walletPays, truncated);
    expect(wallet.message).toContain("an account this transaction");
    expect(wallet.fault).toBe("caller");
  });

  it("tags a sponsored fee-payer failure as a balance cause", () => {
    const { sponsorCause } = describeVaultSimulationError("AccountNotFound", sponsored);
    expect(sponsorCause).toBe("balance");
    const wallet = describeVaultSimulationError("AccountNotFound", walletPays);
    expect(wallet.sponsorCause).toBeUndefined();
  });

  it("uses neutral rent-payer wording when the fee mode is unknown", () => {
    const { message, fault } = describeVaultSimulationError(custom1, undefined, rentLogs);
    expect(message).toContain("the rent payer does not hold enough SOL");
    expect(fault).toBe("caller");
  });

  it("names the caller-provided fee payer for a rent shortfall it funds", () => {
    const { message, fault } = describeVaultSimulationError(custom1, callerProvided, rentLogs);
    expect(message).toContain(`the provided fee payer (${partnerFeePayer})`);
    expect(message).toContain("0.001918899 more");
    expect(describeVaultSimulationError(custom1, callerProvided, rentLogs).refusal).toEqual({
      reason: "insufficient_sol",
      payer: "feePayer",
      feePayer: partnerFeePayer,
      shortfall: "0.001918899",
    });
    expect(message).toContain("Fund the fee payer and retry.");
    expect(fault).toBe("caller");
  });

  it("names a token balance shortfall from the token program's log", () => {
    const { message, fault } = describeVaultSimulationError(custom1, walletPays, [
      "Program log: Error: insufficient funds",
    ]);
    expect(message).toContain("does not hold enough tokens");
    expect(message).toContain("token balance");
    expect(fault).toBe("caller");
  });

  it("falls back to the variant wording when no log signature matches", () => {
    const { message } = describeVaultSimulationError(custom1, walletPays, [
      "Program log: something unrelated",
    ]);
    expect(message).toContain("instruction at index 0 was rejected");
    expect(message).toContain("error code 1");
  });

  it("never refines a transaction-level error from logs", () => {
    const { message } = describeVaultSimulationError("AccountNotFound", walletPays, rentLogs);
    expect(message).toContain("the wallet holds no SOL");
  });

  it("ignores a log claiming a shortfall of zero", () => {
    const { message } = describeVaultSimulationError(custom1, walletPays, [
      "Transfer: insufficient lamports 5, need 5",
    ]);
    expect(message).toContain("instruction at index 0 was rejected");
  });
});

describe("rawSimulationDetails", () => {
  it("carries the raw variant under `simulation`, and nothing when the chain was never asked", () => {
    expect(rawSimulationDetails('"AccountNotFound"')).toEqual({ simulation: '"AccountNotFound"' });
    expect(rawSimulationDetails(undefined)).toBeUndefined();
  });
});

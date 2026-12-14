import { describe, expect, it } from "vitest";
import {
  deriveKaminoDepositQuote,
  deriveKaminoWithdrawQuote,
  type KaminoDepositEstimate,
  type KaminoExitPlanObservation,
} from "./quotes";

/** A 1:1 vault with 0.5 USDC remaining and a 0.01 USDC per-deposit charge. */
function deposit(overrides: Partial<KaminoDepositEstimate> = {}) {
  return deriveKaminoDepositQuote({
    sharesOutBaseUnits: 400_000n,
    shareDecimals: 6,
    tokensForSharesBaseUnits: 400_000n,
    tokenDecimals: 6,
    assetSymbol: "USDC",
    crankFundsBaseUnits: 10_000n,
    minimumDepositBaseUnits: 0n,
    depositCapBaseUnits: 1_500_000n,
    netAumBaseUnits: { numerator: 1_000_000n, denominator: 1n },
    sharesIssuedBaseUnits: 1_000_000n,
    ...overrides,
  });
}

describe("deriveKaminoDepositQuote", () => {
  it("formats a clean estimate at the share mint scale", () => {
    expect(deposit()).toEqual({ sharesOut: "0.4", shareDecimals: 6, issues: [] });
  });

  it("accepts an exact fill and includes crank funds in the maximum request", () => {
    const fill = { sharesOutBaseUnits: 500_000n, tokensForSharesBaseUnits: 500_000n };
    expect(deposit(fill).issues).toEqual([]);
    expect(deposit({ ...fill, tokensForSharesBaseUnits: 500_001n }).issues).toEqual([
      { code: "DEPOSIT_CAP_EXCEEDED", message: "Deposit up to 0.51 USDC right now." },
    ]);
  });

  it("treats a zero cap as unlimited", () => {
    expect(
      deposit({
        depositCapBaseUnits: 0n,
        tokensForSharesBaseUnits: 900_000n,
        sharesOutBaseUnits: 900_000n,
      }).issues
    ).toEqual([]);
  });

  it("checks a first deposit 1:1 against the whole cap", () => {
    const first = {
      netAumBaseUnits: { numerator: 0n, denominator: 1n },
      sharesIssuedBaseUnits: 0n,
      sharesOutBaseUnits: 1_500_000n,
    };
    expect(deposit({ ...first, tokensForSharesBaseUnits: 1_500_000n }).issues).toEqual([]);
    expect(deposit({ ...first, tokensForSharesBaseUnits: 1_500_001n }).issues).toEqual([
      { code: "DEPOSIT_CAP_EXCEEDED", message: "Deposit up to 1.51 USDC right now." },
    ]);
  });

  it("catches a cap reduction even if both amounts mint the same whole shares", () => {
    const capped = {
      netAumBaseUnits: { numerator: 1_100_000n, denominator: 1n },
      depositCapBaseUnits: 1_650_000n,
      tokensForSharesBaseUnits: 550_001n,
      sharesOutBaseUnits: 500_000n,
    };
    expect(deposit(capped).issues).toEqual([
      { code: "DEPOSIT_CAP_EXCEEDED", message: "Deposit up to 0.56 USDC right now." },
    ]);
    expect(deposit({ ...capped, minimumDepositBaseUnits: 550_001n }).issues).toEqual([
      {
        code: "DEPOSIT_CAP_EXCEEDED",
        message: "Deposits are unavailable. Try again later.",
      },
    ]);
  });

  it("gives one reason when a full vault would also mint zero shares", () => {
    expect(deposit({ depositCapBaseUnits: 900_000n, sharesOutBaseUnits: 0n }).issues).toEqual([
      {
        code: "DEPOSIT_CAP_EXCEEDED",
        message: "Deposits are unavailable. Try again later.",
      },
    ]);
  });

  it("includes the charge in the minimum and accepts equality", () => {
    const below = { minimumDepositBaseUnits: 400_001n, crankFundsBaseUnits: 5_000n };
    expect(deposit(below).issues).toEqual([
      { code: "DEPOSIT_BELOW_MINIMUM", message: "Deposit at least 0.405001 USDC." },
    ]);
    expect(deposit({ minimumDepositBaseUnits: 400_000n }).issues).toEqual([]);
  });

  it("checks the rounded token debit against the minimum using fractional AUM", () => {
    // At 1100.1 assets per 1000 shares, 1000 buys 908 shares. The program
    // charges ceil(1100.1 * 908 / 1000) = 999. One more atom buys 909.
    const priced = {
      netAumBaseUnits: { numerator: 11_001n, denominator: 10n },
      sharesIssuedBaseUnits: 1_000n,
      minimumDepositBaseUnits: 1_000n,
      crankFundsBaseUnits: 2n,
    };
    expect(
      deposit({ ...priced, tokensForSharesBaseUnits: 1_000n, sharesOutBaseUnits: 908n }).issues
    ).toEqual([{ code: "DEPOSIT_BELOW_MINIMUM", message: "Deposit at least 0.001003 USDC." }]);
    expect(
      deposit({ ...priced, tokensForSharesBaseUnits: 1_001n, sharesOutBaseUnits: 909n }).issues
    ).toEqual([]);
  });

  it.each([-5n, 0n, 1n])(
    "counts the charge and one whole share unit for %s net atoms",
    (tokens) => {
      expect(
        deposit({
          tokensForSharesBaseUnits: tokens,
          sharesOutBaseUnits: 0n,
          sharesIssuedBaseUnits: 500_000n,
          assetSymbol: null,
        }).issues
      ).toEqual([{ code: "ZERO_SHARES_OUT", message: "Deposit at least 0.010002 tokens." }]);
    }
  );

  it("withholds speculative limits on a pricing mismatch or a reward tick", () => {
    expect(
      deposit({ tokensForSharesBaseUnits: 800_000n, sharesOutBaseUnits: 499_999n }).issues
    ).toEqual([]);
    expect(deposit({ netAumBaseUnits: null, sharesOutBaseUnits: 0n }).issues).toEqual([
      {
        code: "ZERO_SHARES_OUT",
        message: "This deposit would give you no shares.",
      },
    ]);
    expect(deposit({ netAumBaseUnits: null, minimumDepositBaseUnits: 500_000n }).issues).toEqual([
      { code: "DEPOSIT_BELOW_MINIMUM", message: "This deposit is below the vault minimum." },
    ]);
  });
});

function observation(
  overrides: Partial<KaminoExitPlanObservation> = {}
): KaminoExitPlanObservation {
  return {
    instructionNets: [1_000_000n],
    remainingBaseUnits: 0n,
    minimumWithdrawalBaseUnits: 1_000n,
    assetDecimals: 6,
    assetSymbol: "USDC",
    ...overrides,
  };
}

describe("deriveKaminoWithdrawQuote", () => {
  it("counts each payout once when every part clears the minimum", () => {
    expect(deriveKaminoWithdrawQuote(observation({ instructionNets: [998_999n, 1_001n] }))).toEqual(
      { assetsOut: "1", assetDecimals: 6, issues: [] }
    );
  });

  it("reports available liquidity without suggesting a larger amount", () => {
    const quote = deriveKaminoWithdrawQuote(observation({ remainingBaseUnits: 250_000n }));
    expect(quote.issues).toEqual([
      {
        code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY",
        message: "Only 0.75 USDC is available. Try a smaller amount.",
      },
    ]);
  });

  it.each([0n, 1n, 1_000n])(
    "does not suggest a smaller withdrawal when only %s atoms are available",
    (available) => {
      const quote = deriveKaminoWithdrawQuote(
        observation({ remainingBaseUnits: 1_000_000n - available })
      );
      expect(quote.issues).toEqual([
        {
          code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY",
          message: "Too little is available to withdraw. Try again later.",
        },
      ]);
    }
  );

  it("reports a withdrawal that fees consume", () => {
    const quote = deriveKaminoWithdrawQuote(
      observation({ instructionNets: [0n], minimumWithdrawalBaseUnits: 0n })
    );
    expect(quote.assetsOut).toBe("0");
    expect(quote.issues).toEqual([
      {
        code: "ZERO_ASSETS_OUT",
        message: "Nothing remains after fees. Try a larger amount.",
      },
    ]);
  });

  it("explains a zero payout on one part when the vault has no minimum", () => {
    const quote = deriveKaminoWithdrawQuote(
      observation({ instructionNets: [1_000_000n, 0n], minimumWithdrawalBaseUnits: 0n })
    );
    expect(quote.issues).toEqual([
      {
        code: "BELOW_MINIMUM_WITHDRAWAL",
        message: "One part would pay nothing. Try a different amount.",
      },
    ]);
  });

  it.each([0n, 999n, 1_000n])("checks each split payout, including %s atoms", (short) => {
    const quote = deriveKaminoWithdrawQuote(observation({ instructionNets: [999_000n, short] }));
    expect(quote.issues).toEqual([
      {
        code: "BELOW_MINIMUM_WITHDRAWAL",
        message: "Each part must exceed 0.001 USDC after fees. Try a different amount.",
      },
    ]);
  });

  it("uses a strict, vault-specific minimum in the payout token", () => {
    const input = { assetSymbol: "USDG", minimumWithdrawalBaseUnits: 10n };
    expect(
      deriveKaminoWithdrawQuote(observation({ ...input, instructionNets: [10n] })).issues
    ).toEqual([
      {
        code: "BELOW_MINIMUM_WITHDRAWAL",
        message: "Withdraw more than 0.00001 USDG after fees.",
      },
    ]);
    expect(
      deriveKaminoWithdrawQuote(observation({ ...input, instructionNets: [11n] })).issues
    ).toEqual([]);
  });
});

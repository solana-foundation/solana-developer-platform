pub use sdp_intents_builder::refusal::finish;

/// A precondition that the builder reads from the accounts and that does not hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    AssetMismatch,
    ZeroAmount,
    BelowMinimumDeposit,
    DepositCapReached,
    InsufficientBalance,
    SharesBelowMinimum,
    ZeroShares,
    InsufficientShares,
    NoReserves,
    InsufficientLiquidity,
    AmountBelowMinimum,
}

impl sdp_intents_builder::refusal::Refusal for Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::AssetMismatch => "assetMismatch",
            Self::ZeroAmount => "zeroAmount",
            Self::BelowMinimumDeposit => "belowMinimumDeposit",
            Self::DepositCapReached => "depositCapReached",
            Self::InsufficientBalance => "insufficientBalance",
            Self::SharesBelowMinimum => "sharesBelowMinimum",
            Self::ZeroShares => "zeroShares",
            Self::InsufficientShares => "insufficientShares",
            Self::NoReserves => "noReserves",
            Self::InsufficientLiquidity => "insufficientLiquidity",
            Self::AmountBelowMinimum => "amountBelowMinimum",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::AssetMismatch => "the asset is not the token mint of the vault",
            Self::ZeroAmount => "the amount is zero",
            Self::BelowMinimumDeposit => "the amount is below the minimum deposit of the vault",
            Self::DepositCapReached => "the deposit takes the vault above its deposit cap",
            Self::InsufficientBalance => "the owner holds less of the asset than the amount",
            Self::SharesBelowMinimum => "the vault mints fewer shares than the minimum for this amount",
            Self::ZeroShares => "the share amount is zero",
            Self::InsufficientShares => "the owner holds fewer shares than the share amount",
            Self::NoReserves => "the vault allocates to no reserve",
            Self::InsufficientLiquidity => "the vault and its reserves hold less liquidity than the withdrawal needs",
            Self::AmountBelowMinimum => "the shares are worth less than the minimum amount",
        }
    }
}

pub type Stop = sdp_intents_builder::refusal::Stop<Refusal>;

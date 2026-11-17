//! The refusals of the builder: the preconditions that it reads before it builds.

/// A precondition that does not hold, as the builder returns it in `Refused`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: &'static str,
}

pub const ZERO_AMOUNT: Refusal = Refusal { code: "zeroAmount", message: "the amount is zero" };
pub const INVALID_SQUARES: Refusal =
    Refusal { code: "invalidSquares", message: "the squares are empty, repeat a square, or name a square above 24" };
pub const NOT_THE_BOARD: Refusal = Refusal { code: "notTheBoard", message: "the board is not the ORE board" };
pub const ROUND_CLOSED: Refusal =
    Refusal { code: "roundClosed", message: "the current round takes no deploys until ORE resets the board" };
pub const AUTOMATION_ACTIVE: Refusal = Refusal {
    code: "automationActive",
    message: "the owner has an ORE automation, which sets the amount and the squares of a deploy",
};
pub const NOT_A_MINER: Refusal = Refusal { code: "notAMiner", message: "the miner account is not an ORE miner" };
pub const ALREADY_DEPLOYED: Refusal = Refusal {
    code: "alreadyDeployed",
    message: "the owner deployed on a square of the request in this round, and ORE skips that square",
};
pub const MAX_SPEND_EXCEEDED: Refusal =
    Refusal { code: "maxSpendExceeded", message: "the deploy, its fees, and its rent cost more than maxSpend" };
pub const INSUFFICIENT_BALANCE: Refusal =
    Refusal { code: "insufficientBalance", message: "the owner holds less SOL than the deploy costs" };
pub const INSUFFICIENT_ORE: Refusal =
    Refusal { code: "insufficientBalance", message: "the owner holds less ORE than the amount" };
pub const NOT_A_STAKE: Refusal =
    Refusal { code: "notAStake", message: "the stake account is not an ORE Stake account of the owner" };

//! A plan as the call of a program that runs its intent by CPI, and the intents that landed calls
//! hold. It does no IO, so the client and the programs' tests both build calls with it.

pub mod bunker;
pub mod check_call;
pub mod landed;

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}

//! Private spends through Solana Privacy Rings by Helius, for the `shielded` recipe kind
//! (`packages/sdp-intents/DESIGN.md`, 4.17).
//!
//! A spend's statement names the notes that it creates and the public amounts that it deposits and
//! withdraws. [`Shielded::prepare`] builds any statement: it picks the wallet's notes that cover it,
//! proves it through the prover that the caller names, and verifies the proof. The result is an
//! unsigned v1 message of one pool instruction, which the wallet's Solana key and the fee payer
//! sign. This is the confidential rail: amounts and recipients are hidden, and the signers are
//! public.

mod assets;
mod balances;
mod connection;
mod error;
mod keys;
mod prepared;
mod spends;
mod statement;
#[cfg(test)]
mod tests;
mod wallet;

pub use connection::{Endpoints, Shielded};
pub use error::ShieldedError;
pub use keys::proving_key_set;
pub use prepared::{nullifier_accounts, pool_program, PreparedSpend};
pub use statement::{Amount, Leg, NoteOut, Statement, TokenAccount};
pub use wallet::ShieldedWallet;

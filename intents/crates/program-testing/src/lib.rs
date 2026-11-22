//! Prepares intents against LiteSVM with the planner, as `sdp-intents-client` does against RPC, so a
//! program's tests run the same `prepare` that the service runs.
//!
//! ```no_run
//! use sdp_intents_program_testing::{definitions, prepare, send, svm, Documents};
//!
//! # fn run(intent: &str, fee_payer: &solana_address::Address, signers: &[&anchor_v2_testing::Keypair]) -> Result<(), Box<dyn std::error::Error>> {
//! let mut svm = svm()?;
//! let documents =
//!     Documents::compile(&[definitions::TOKEN_TRANSFER], &[definitions::SYSTEM_TRANSFER], intent, fee_payer)?;
//! let plan = prepare(&svm, &documents)?;
//! send(&mut svm, &plan, signers).map_err(|error| format!("{error:?}"))?;
//! # Ok(())
//! # }
//! ```
//!
//! A simulation runs as a legacy transaction with the ComputeBudget instructions of its budget
//! first, although LiteSVM 0.18 also runs v1 transactions. The planner checks only the plan's instructions,
//! so those instructions do not change a check.

mod convert;
pub mod definitions;
mod documents;
mod fixtures;
mod landed;
mod preparation;
mod sending;
mod simulation;
mod verification;

use sdp_intents_spec::Address;
const SCRATCH: Address = Address([0x5c; 32]);
const TOKEN_ACCOUNT_RENT: u64 = 2_039_280;
const ORGANIZATIONS: [&str; 2] = ["solana.org", "ore.com"];
pub use documents::Documents;
pub use fixtures::{fetch, fixture_program, load_fixture_accounts, spl_token_account, svm};
pub use landed::landed;
pub use preparation::{
    built, prepare, prepare_answering, prepare_flow_step, prepare_flow_steps, prepare_intents, prepare_recorded,
    prepare_request, prepare_stated, prepare_witnessed, Prepared, PreparedSimulation,
};

pub use sending::{send, send_instructions, v1_size, SendError};
pub use simulation::simulate;
pub use verification::{verify, verify_known, verify_labeled};

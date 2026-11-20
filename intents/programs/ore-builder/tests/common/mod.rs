//! The LiteSVM setup of the plan tests: the builder, one mainnet program, and every account of a
//! mainnet fixture, the clock included. The owner and the fee payer each hold 1 SOL.

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use solana_address::Address;

use ore_builder::refusals::Refusal;
use sdp_intents_planner::PlanError;
use sdp_intents_program_testing::{fixture_program, load_fixture_accounts};

const BUILDER_PROGRAM: &[u8] = include_bytes!("../../../target/deploy/ore_builder.so");

pub const SOL: u64 = 1_000_000_000;

pub struct Wallets {
    pub fee_payer: Keypair,
    pub owner: Keypair,
}

pub struct Setup {
    pub svm: LiteSVM,
    pub wallets: Wallets,
}

/// `program_file` is a file of `fixtures`, and `fixture_accounts` is a `getMultipleAccounts` dump.
pub fn setup(program: Address, program_file: &str, fixture_accounts: &str) -> Result<Setup, String> {
    let mut svm = sdp_intents_program_testing::svm()?;
    svm.add_program(ore_builder::id(), BUILDER_PROGRAM).map_err(debug)?;
    svm.add_program(program, &fixture_program(env!("CARGO_MANIFEST_DIR"), program_file)?).map_err(debug)?;
    load_fixture_accounts(&mut svm, fixture_accounts)?;

    let wallets = Wallets { fee_payer: Keypair::new(), owner: Keypair::new() };

    for wallet in [&wallets.fee_payer, &wallets.owner] {
        svm.airdrop(&wallet.pubkey(), SOL).map_err(|failed| format!("{:?}", failed.err))?;
    }

    Ok(Setup { svm, wallets })
}

pub fn debug(error: impl core::fmt::Debug) -> String {
    format!("{error:?}")
}

pub fn refused(refusal: Refusal) -> Option<PlanError> {
    Some(PlanError::Refused { code: refusal.code.into(), message: refusal.message.into() })
}

//! The programs outside the library that take the rent payer as the funder of an account they
//! create. Each states its funder slots: the instructions that take the payer, by a prefix of their
//! data, and the account index of the payer in each. [`payer_for`] names the rent payer only for
//! these programs, and [`crate::Build::instruction`] refuses the rent payer in any other slot. The
//! trait is sealed, so a new program is a change to this file.
//!
//! The library's own System and ATA creates name the rent payer through the funded-create helpers
//! of [`crate::Build`], and a builder never writes those instructions itself.

use pinocchio::address::Address;
use sdp_intents_spec::REGISTRY_PROGRAM;

use crate::meta::RENT_PAYER;

mod sealed {
    pub trait Sealed {}
}

/// A program whose instructions take the rent payer in funder slots. Its slots are in
/// `sdp_intents_engine::payers::PROGRAM_FUNDER_SLOTS`, which the planner and the registry also read.
pub trait PayerProgram: sealed::Sealed {
    const ID: Address;
}

/// Squads v4: `vault_transaction_create` and `proposal_create` create their account, and
/// `config_transaction_execute` grows the multisig for a new member.
pub struct SquadsV4;

/// ORE Stake: a first `deposit` opens the stake account and its token account.
pub struct OreStake;

/// The SDP registry: every instruction that creates an account takes the payer first.
pub struct Registry;

impl sealed::Sealed for SquadsV4 {}
impl sealed::Sealed for OreStake {}
impl sealed::Sealed for Registry {}

impl PayerProgram for SquadsV4 {
    const ID: Address = Address::from_str_const("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
}

impl PayerProgram for OreStake {
    const ID: Address = Address::from_str_const("stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH");
}

impl PayerProgram for Registry {
    const ID: Address = Address::new_from_array(REGISTRY_PROGRAM.0);
}

/// The rent payer, for the funder slot of an instruction of `P`.
pub const fn payer_for<P: PayerProgram>() -> Address {
    RENT_PAYER
}

/// Whether account `index` of an instruction of `P` with `data` takes the rent payer.
pub fn takes_payer<P: PayerProgram>(data: &[u8], index: usize) -> bool {
    is_funder_slot(&P::ID, data, index)
}

/// A slot of a program outside the library. The library's own System and ATA creates name the
/// payer through the funded-create helpers, so a builder never writes them itself.
pub(crate) fn is_funder_slot(program: &Address, data: &[u8], index: usize) -> bool {
    sdp_intents_engine::payers::is_program_funder_slot(&sdp_intents_spec::Address(program.to_bytes()), data, index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_funder_slot_needs_its_program_its_data_and_its_index() {
        let create = [0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3, 7];

        assert!(is_funder_slot(&SquadsV4::ID, &create, 3));
        assert!(is_funder_slot(&OreStake::ID, &[10], 1));
        assert!(!is_funder_slot(&SquadsV4::ID, &create, 2));
        assert!(!is_funder_slot(&SquadsV4::ID, &[0; 9], 3));
        assert!(!is_funder_slot(&OreStake::ID, &create, 3));
        assert!(is_funder_slot(&Registry::ID, &[1, 2], 0));
        assert!(!is_funder_slot(&crate::programs::SYSTEM, &[2, 0, 0, 0], 0));
    }
}

//! The payers of a plan and where an instruction may name them. A payer funds the accounts that
//! the transaction creates, so an instruction names it only in a funder slot: the account that a
//! System or an associated token account create takes as the funder, or a slot of a program in
//! [`PROGRAM_FUNDER_SLOTS`]. A payer in any other slot could lose lamports to the program that the
//! instruction calls. The planner, the registry's `verify_intent` and the builder library all read
//! the slots here.

use sdp_intents_spec::builder::PAYER_RENT_PLACEHOLDER;
use sdp_intents_spec::Address;

use crate::ASSOCIATED_TOKEN_PROGRAM;

const SYSTEM_PROGRAM: Address = Address([0; 32]);
/// `CreateAccount` and `CreateAccountWithSeed` take the funder first.
const SYSTEM_CREATES: [[u8; 4]; 2] = [[0, 0, 0, 0], [3, 0, 0, 0]];

/// An instruction of a program that takes the payer as a funder: its data starts with
/// `data_prefix`, and the payer is account `index`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FunderSlot {
    pub data_prefix: &'static [u8],
    pub index: usize,
}

/// `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`.
const SQUADS_V4: Address = Address([
    6, 129, 196, 206, 71, 226, 35, 104, 184, 177, 85, 94, 200, 135, 175, 9, 46, 252, 126, 251, 182, 108, 163, 245, 47,
    191, 104, 212, 172, 156, 183, 168,
]);
/// `stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH`.
const ORE_STAKE: Address = Address([
    13, 9, 93, 69, 99, 44, 92, 91, 216, 77, 13, 163, 99, 98, 141, 110, 224, 89, 157, 62, 245, 37, 244, 189, 201, 155,
    172, 6, 43, 93, 112, 190,
]);

/// `ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW`, the Privacy Rings pool.
pub const PRIVACY_RINGS_POOL: Address = Address([
    12, 188, 181, 120, 174, 97, 37, 129, 50, 238, 175, 106, 193, 33, 192, 164, 43, 136, 162, 232, 79, 177, 30, 126, 45,
    91, 160, 175, 209, 39, 49, 99,
]);

/// The programs outside System and the associated token account program that take a payer:
/// - Squads v4: `vault_transaction_create`, `config_transaction_create` and `proposal_create`
///   create their account, and `config_transaction_execute` grows the multisig for a new member.
/// - ORE Stake: a first `deposit` opens the stake account and its token account.
/// - The SDP registry: every instruction that creates an account takes the payer first.
/// - The Privacy Rings pool: a spend takes the payer first, for the nullifier and note accounts
///   that it creates. The pool checks each spend by its proof.
pub const PROGRAM_FUNDER_SLOTS: [(Address, &[FunderSlot]); 4] = [
    (
        SQUADS_V4,
        &[
            FunderSlot { data_prefix: &[0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3], index: 3 },
            FunderSlot { data_prefix: &[0x9b, 0xec, 0x57, 0xe4, 0x89, 0x4b, 0x51, 0x27], index: 3 },
            FunderSlot { data_prefix: &[0xdc, 0x3c, 0x49, 0xe0, 0x1e, 0x6c, 0x4f, 0x9f], index: 3 },
            FunderSlot { data_prefix: &[0x72, 0x92, 0xf4, 0xbd, 0xfc, 0x8c, 0x24, 0x28], index: 4 },
        ],
    ),
    (ORE_STAKE, &[FunderSlot { data_prefix: &[10], index: 1 }]),
    (sdp_intents_spec::REGISTRY_PROGRAM, &[FunderSlot { data_prefix: &[], index: 0 }]),
    (PRIVACY_RINGS_POOL, &[FunderSlot { data_prefix: &[], index: 0 }]),
];

/// Whether account `index` of an instruction of `program` with `data` is a funder slot of a
/// program in [`PROGRAM_FUNDER_SLOTS`].
pub fn is_program_funder_slot(program: &Address, data: &[u8], index: usize) -> bool {
    PROGRAM_FUNDER_SLOTS
        .iter()
        .filter(|(id, _)| id == program)
        .flat_map(|(_, slots)| slots.iter())
        .any(|slot| slot.index == index && data.starts_with(slot.data_prefix))
}

/// Whether account `index` of an instruction of `program` with `data` funds an account that the
/// instruction creates.
pub fn is_funder_slot(program: &Address, data: &[u8], index: usize) -> bool {
    let system_create = *program == SYSTEM_PROGRAM && SYSTEM_CREATES.iter().any(|tag| data.starts_with(tag));
    let ata_create = *program == ASSOCIATED_TOKEN_PROGRAM && matches!(data, [] | [0] | [1]);

    ((system_create || ata_create) && index == 0) || is_program_funder_slot(program, data, index)
}

/// The fee payer and the rent payer of the plan that holds the intent. A builder names the rent payer with a placeholder,
/// and never names the fee payer. In hashed mode it hashes the rent payer's address in place of the placeholder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Payers<'a> {
    pub fee: &'a Address,
    pub rent: &'a Address,
}

impl<'a> Payers<'a> {
    /// The rent payer for the placeholder, or the address itself for any other address.
    pub fn replace_placeholder<'b>(&self, address: &'b Address) -> &'b Address
    where
        'a: 'b,
    {
        if *address == PAYER_RENT_PLACEHOLDER {
            return self.rent;
        }

        address
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_funder_slot_needs_its_program_its_data_and_its_index() {
        let squads = PROGRAM_FUNDER_SLOTS[0].0;
        let create = [0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3, 7];

        assert!(is_funder_slot(&SYSTEM_PROGRAM, &[0, 0, 0, 0, 9], 0));
        assert!(!is_funder_slot(&SYSTEM_PROGRAM, &[2, 0, 0, 0], 0), "a transfer funds no account");
        assert!(!is_funder_slot(&SYSTEM_PROGRAM, &[0, 0, 0, 0], 1));
        assert!(is_funder_slot(&ASSOCIATED_TOKEN_PROGRAM, &[1], 0));
        assert!(!is_funder_slot(&ASSOCIATED_TOKEN_PROGRAM, &[2], 0));
        assert!(is_funder_slot(&squads, &create, 3));
        assert!(!is_funder_slot(&squads, &create, 2));
        assert!(!is_program_funder_slot(&SYSTEM_PROGRAM, &[0, 0, 0, 0], 0));
    }

    #[test]
    fn the_program_constants_are_their_addresses() {
        let text = |address: &Address| solana_address::Address::new_from_array(address.0).to_string();

        assert_eq!(text(&PROGRAM_FUNDER_SLOTS[0].0), "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
        assert_eq!(text(&PROGRAM_FUNDER_SLOTS[1].0), "stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH");
        assert_eq!(text(&PROGRAM_FUNDER_SLOTS[2].0), "9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp");
    }

    #[test]
    fn maps_the_placeholder_to_the_rent_payer() {
        let fee = Address([1; 32]);
        let rent = Address([2; 32]);
        let payers = Payers { fee: &fee, rent: &rent };

        assert_eq!(payers.replace_placeholder(&PAYER_RENT_PLACEHOLDER), &rent);
        assert_eq!(payers.replace_placeholder(&fee), &fee);
    }
}

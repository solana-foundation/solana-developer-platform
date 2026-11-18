//! Instructions in message form: the layout of a builder's instruction section, where each account
//! takes the union of its roles in all the instructions. A message, such as a multisig's stored
//! transaction, holds one role for each account, and every instruction runs with that role. So a
//! builder that reads a message, and the registry that builds the intent the message should hold,
//! both write this form and compare its SHA-256. A message that grants an account more than its
//! instructions need has another form, and the comparison refuses it.

use sdp_intents_spec::builder::{AccountMetaV1, InstructionHeaderV1};
use sdp_intents_spec::wire::PodU16;
use sdp_intents_spec::{AccountRole, Address};

use crate::EngineError;

/// One instruction, read in place from wherever the caller holds it.
pub trait MessageInstruction {
    fn program(&self) -> Address;
    fn account_count(&self) -> usize;
    fn account(&self, index: usize) -> Option<(Address, AccountRole)>;
    fn data(&self) -> &[u8];
}

/// Writes `instructions` in message form to `write`, in pieces. The caller hashes what it writes.
pub fn message_form<I: MessageInstruction>(
    instructions: &[I],
    mut write: impl FnMut(&[u8]),
) -> Result<(), EngineError> {
    for instruction in instructions {
        let header = InstructionHeaderV1 {
            program: instruction.program(),
            num_accounts: u8::try_from(instruction.account_count()).map_err(|_| EngineError::TooManyAccounts)?,
            data_len: PodU16::new(u16::try_from(instruction.data().len()).map_err(|_| EngineError::BadEncoding)?),
        };
        write(bytemuck::bytes_of(&header));

        for index in 0..instruction.account_count() {
            let (address, _) = instruction.account(index).ok_or(EngineError::BadEncoding)?;
            let role = union_role(instructions, &address);
            write(bytemuck::bytes_of(&AccountMetaV1 { address, role: role.into() }));
        }

        write(instruction.data());
    }

    Ok(())
}

fn union_role<I: MessageInstruction>(instructions: &[I], address: &Address) -> AccountRole {
    let roles = instructions
        .iter()
        .flat_map(|instruction| (0..instruction.account_count()).filter_map(|index| instruction.account(index)))
        .filter(|(named, _)| named == address)
        .map(|(_, role)| role);
    let (writable, signer) =
        roles.fold((false, false), |(writable, signer), role| (writable || role.writable(), signer || role.signer()));

    AccountRole::new(writable, signer)
}

#[cfg(test)]
mod tests {
    extern crate std;

    use std::vec::Vec;

    use super::*;

    struct Plain {
        program: Address,
        accounts: Vec<(Address, AccountRole)>,
        data: Vec<u8>,
    }

    impl MessageInstruction for Plain {
        fn program(&self) -> Address {
            self.program
        }

        fn account_count(&self) -> usize {
            self.accounts.len()
        }

        fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
            self.accounts.get(index).copied()
        }

        fn data(&self) -> &[u8] {
            &self.data
        }
    }

    fn written(instructions: &[Plain]) -> Vec<u8> {
        let mut bytes = Vec::new();
        message_form(instructions, |piece| bytes.extend_from_slice(piece)).unwrap();

        bytes
    }

    /// The vault funds an account in the first instruction and authorizes a transfer in the second,
    /// so it is a writable signer in both.
    #[test]
    fn each_account_takes_the_union_of_its_roles() {
        let vault = Address([1; 32]);
        let other = Address([2; 32]);
        let instructions = [
            Plain { program: Address([9; 32]), accounts: vec![(vault, AccountRole::Writable)], data: vec![1] },
            Plain {
                program: Address([9; 32]),
                accounts: vec![(vault, AccountRole::ReadonlySigner), (other, AccountRole::Readonly)],
                data: vec![2, 3],
            },
        ];

        let bytes = written(&instructions);
        let header_len = core::mem::size_of::<InstructionHeaderV1>();
        let meta_len = core::mem::size_of::<AccountMetaV1>();
        let first_role = bytes[header_len + 32];
        let second_role = bytes[header_len + meta_len + 1 + header_len + 32];
        let other_role = bytes[header_len + meta_len + 1 + header_len + meta_len + 32];

        assert_eq!(first_role, u8::from(AccountRole::WritableSigner));
        assert_eq!(second_role, u8::from(AccountRole::WritableSigner));
        assert_eq!(other_role, u8::from(AccountRole::Readonly));
        assert_eq!(bytes.len(), 2 * header_len + 3 * meta_len + 3);
    }
}

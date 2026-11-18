//! A vault transaction's stored message: the counts of signers, writable signers, and writable
//! non-signers, the account keys, the instructions, and the address lookup tables. Each instruction
//! runs with each account's role in the message, so the message form of the instructions holds those
//! roles (`sdp_intents_engine::message_form`). A message that loads accounts from lookup tables is
//! refused, because the builder would need each table's data.

use alloc::vec::Vec;

use pinocchio::address::Address as ProgramAddress;
use sdp_intents_builder::Meta;
use sdp_intents_engine::{message_form, MessageInstruction};
use sdp_intents_spec::{AccountRole, Address};

use crate::refusal::Refusal;
use crate::squads::Reader;

/// The message's keys and the counts that give each key's role.
struct Keys<'d> {
    keys: &'d [u8],
    signers: usize,
    writable_signers: usize,
    writable_non_signers: usize,
}

impl Keys<'_> {
    fn len(&self) -> usize {
        self.keys.len() / 32
    }

    fn address(&self, index: u8) -> Option<Address> {
        let start = usize::from(index).checked_mul(32)?;
        let bytes = self.keys.get(start..)?.first_chunk::<32>()?;

        Some(Address(*bytes))
    }

    /// The writable signers come first, then the readonly signers, then the writable non-signers.
    fn role(&self, index: u8) -> AccountRole {
        let index = usize::from(index);
        let signer = index < self.signers;
        let writable = match signer {
            true => index < self.writable_signers,
            false => index.saturating_sub(self.signers) < self.writable_non_signers,
        };

        AccountRole::new(writable, signer)
    }
}

/// One stored instruction, with its accounts as indexes into the keys.
struct StoredInstruction<'d> {
    program: Address,
    accounts: &'d [u8],
    data: &'d [u8],
}

pub struct StoredMessage<'d> {
    keys: Keys<'d>,
    instructions: Vec<StoredInstruction<'d>>,
}

impl<'d> StoredMessage<'d> {
    pub fn read(mut message: Reader<'d>) -> Result<Self, Refusal> {
        let signers = usize::from(message.byte()?);
        let writable_signers = usize::from(message.byte()?);
        let writable_non_signers = usize::from(message.byte()?);
        let keys = Keys { keys: message.list(32)?, signers, writable_signers, writable_non_signers };

        let count = u32::from_le_bytes(*message.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);
        let instructions = (0..count)
            .map(|_| {
                let program = message.byte()?;
                let accounts = message.list(1)?;
                let data = message.list(1)?;
                let in_keys = |index: &u8| usize::from(*index) < keys.len();

                match (keys.address(program), accounts.iter().all(in_keys)) {
                    (Some(program), true) => Ok(StoredInstruction { program, accounts, data }),
                    _ => Err(Refusal::LookupTables),
                }
            })
            .collect::<Result<Vec<_>, Refusal>>()?;

        let lookup_tables = u32::from_le_bytes(*message.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);

        if lookup_tables != 0 {
            return Err(Refusal::LookupTables);
        }

        Ok(Self { keys, instructions })
    }

    /// The SHA-256 of the instructions in message form.
    pub fn instructions_hash(&self) -> Result<[u8; 32], Refusal> {
        let resolved: Vec<Resolved<'_, 'd>> =
            self.instructions.iter().map(|instruction| Resolved { keys: &self.keys, instruction }).collect();
        let mut bytes = Vec::new();
        message_form(&resolved, |piece| bytes.extend_from_slice(piece)).map_err(|_| Refusal::BadAccount)?;

        Ok(solana_sha256_hasher::hashv(&[&bytes]).to_bytes())
    }

    /// Each key, in order, with its role in the message, as `vault_transaction_execute` takes them.
    /// The vault signs by its seeds, so no key is a signer.
    pub fn execute_metas(&self) -> Vec<Meta> {
        (0..self.keys.len())
            .filter_map(|index| u8::try_from(index).ok())
            .filter_map(|index| {
                let address = self.keys.address(index)?;
                let role = self.keys.role(index);

                Some(Meta::new(&ProgramAddress::new_from_array(address.0), false, role.writable()))
            })
            .collect()
    }
}

/// A stored instruction with the keys that resolve its indexes.
struct Resolved<'k, 'd> {
    keys: &'k Keys<'d>,
    instruction: &'k StoredInstruction<'d>,
}

impl MessageInstruction for Resolved<'_, '_> {
    fn program(&self) -> Address {
        self.instruction.program
    }

    fn account_count(&self) -> usize {
        self.instruction.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        let key = *self.instruction.accounts.get(index)?;

        Some((self.keys.address(key)?, self.keys.role(key)))
    }

    fn data(&self) -> &[u8] {
        self.instruction.data
    }
}

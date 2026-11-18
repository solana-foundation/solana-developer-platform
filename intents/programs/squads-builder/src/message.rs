//! A vault transaction's stored message: the counts of signers, writable signers, and writable
//! non-signers, the account keys, the instructions, and the address lookup tables. Each instruction
//! runs with each account's role in the message, so the message form of the instructions holds those
//! roles (`sdp_intents_engine::message_form`).
//!
//! An instruction's account index runs over the static keys, then every writable key that the
//! tables load, in table order, then every readonly one. The builder reads each table's account,
//! which the caller passes in a `MoreAccounts` round.

use alloc::vec::Vec;

use pinocchio::account::AccountView;
use pinocchio::address::Address as ProgramAddress;
use sdp_intents_builder::Meta;
use sdp_intents_engine::{message_form, MessageInstruction};
use sdp_intents_spec::{AccountRole, Address};

use crate::refusal::Refusal;
use crate::squads::Reader;

const ADDRESS_LOOKUP_TABLE_PROGRAM: ProgramAddress =
    ProgramAddress::from_str_const("AddressLookupTab1e1111111111111111111111111");
/// A lookup table holds a 56-byte header before its addresses.
const LOOKUP_TABLE_HEADER: usize = 56;

/// One lookup of the message: the table, and the indexes in it of the keys that it loads.
struct Lookup<'d> {
    table: Address,
    writable: &'d [u8],
    readonly: &'d [u8],
}

/// The message's keys and the counts that give each static key's role, then the loaded keys.
struct Keys<'d> {
    keys: &'d [u8],
    signers: usize,
    writable_signers: usize,
    writable_non_signers: usize,
    loaded_writable: Vec<Address>,
    loaded_readonly: Vec<Address>,
}

impl Keys<'_> {
    fn static_len(&self) -> usize {
        self.keys.len() / 32
    }

    fn len(&self) -> usize {
        self.static_len().saturating_add(self.loaded_writable.len()).saturating_add(self.loaded_readonly.len())
    }

    fn address(&self, index: u8) -> Option<Address> {
        let index = usize::from(index);

        if let Some(bytes) = index.checked_mul(32).and_then(|start| self.keys.get(start..)?.first_chunk::<32>()) {
            return Some(Address(*bytes));
        }

        let loaded = index.checked_sub(self.static_len())?;

        match loaded.checked_sub(self.loaded_writable.len()) {
            None => self.loaded_writable.get(loaded).copied(),
            Some(readonly) => self.loaded_readonly.get(readonly).copied(),
        }
    }

    /// The writable signers come first, then the readonly signers, then the writable non-signers.
    /// A loaded key is never a signer.
    fn role(&self, index: u8) -> AccountRole {
        let index = usize::from(index);

        if let Some(loaded) = index.checked_sub(self.static_len()) {
            return AccountRole::new(loaded < self.loaded_writable.len(), false);
        }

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
    program: u8,
    accounts: &'d [u8],
    data: &'d [u8],
}

pub struct StoredMessage<'d> {
    keys: Keys<'d>,
    instructions: Vec<StoredInstruction<'d>>,
    lookups: Vec<Lookup<'d>>,
}

impl<'d> StoredMessage<'d> {
    pub fn read(mut message: Reader<'d>) -> Result<Self, Refusal> {
        let signers = usize::from(message.byte()?);
        let writable_signers = usize::from(message.byte()?);
        let writable_non_signers = usize::from(message.byte()?);
        let keys = message.list(32)?;
        let keys = Keys {
            keys,
            signers,
            writable_signers,
            writable_non_signers,
            loaded_writable: Vec::new(),
            loaded_readonly: Vec::new(),
        };

        let count = u32::from_le_bytes(*message.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);
        let instructions = (0..count)
            .map(|_| {
                Ok(StoredInstruction { program: message.byte()?, accounts: message.list(1)?, data: message.list(1)? })
            })
            .collect::<Result<Vec<_>, Refusal>>()?;

        let tables = u32::from_le_bytes(*message.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);
        let lookups = (0..tables)
            .map(|_| {
                Ok(Lookup {
                    table: Address(*message.address()?),
                    writable: message.list(1)?,
                    readonly: message.list(1)?,
                })
            })
            .collect::<Result<Vec<_>, Refusal>>()?;

        let message = Self { keys, instructions, lookups };

        match message.lookups.is_empty() {
            true => message.checked(),
            false => Ok(message),
        }
    }

    /// The tables that the message loads keys from, in order.
    pub fn lookup_tables(&self) -> Vec<ProgramAddress> {
        self.lookups.iter().map(|lookup| ProgramAddress::new_from_array(lookup.table.0)).collect()
    }

    /// Loads each table's keys from its account, in the order of `lookup_tables`.
    pub fn load(mut self, tables: &[AccountView]) -> Result<Self, Refusal> {
        if tables.len() != self.lookups.len() {
            return Err(Refusal::BadAccount);
        }

        for (lookup, table) in self.lookups.iter().zip(tables) {
            if !table.owned_by(&ADDRESS_LOOKUP_TABLE_PROGRAM) || table.address().as_array() != &lookup.table.0 {
                return Err(Refusal::BadAccount);
            }

            let data = table.try_borrow().map_err(|_| Refusal::BadAccount)?;
            let addresses = data.get(LOOKUP_TABLE_HEADER..).ok_or(Refusal::BadAccount)?;
            let (addresses, _) = addresses.as_chunks::<32>();
            let key = |index: &u8| {
                addresses.get(usize::from(*index)).map(|address| Address(*address)).ok_or(Refusal::BadAccount)
            };

            for index in lookup.writable {
                self.keys.loaded_writable.push(key(index)?);
            }

            for index in lookup.readonly {
                self.keys.loaded_readonly.push(key(index)?);
            }
        }

        self.checked()
    }

    /// Every index names a key.
    fn checked(self) -> Result<Self, Refusal> {
        let len = self.keys.len();
        let in_keys = |index: &u8| usize::from(*index) < len;
        let valid = self
            .instructions
            .iter()
            .all(|instruction| in_keys(&instruction.program) && instruction.accounts.iter().all(in_keys));

        match valid {
            true => Ok(self),
            false => Err(Refusal::BadAccount),
        }
    }

    /// The SHA-256 of the instructions in message form.
    pub fn instructions_hash(&self) -> Result<[u8; 32], Refusal> {
        let resolved = self
            .instructions
            .iter()
            .map(|instruction| {
                let program = self.keys.address(instruction.program).ok_or(Refusal::BadAccount)?;

                Ok(Resolved { keys: &self.keys, program, instruction })
            })
            .collect::<Result<Vec<Resolved<'_, 'd>>, Refusal>>()?;
        let mut bytes = Vec::new();
        message_form(&resolved, |piece| bytes.extend_from_slice(piece)).map_err(|_| Refusal::BadAccount)?;

        Ok(solana_sha256_hasher::hashv(&[&bytes]).to_bytes())
    }

    /// The accounts of `vault_transaction_execute` after its fixed ones: each table, each static key
    /// with its role, then each table's writable keys and its readonly keys. The vault signs by its
    /// seeds, so no key is a signer.
    pub fn execute_metas(&self) -> Vec<Meta> {
        let meta =
            |address: &Address, writable: bool| Meta::new(&ProgramAddress::new_from_array(address.0), false, writable);
        let tables = self.lookups.iter().map(|lookup| meta(&lookup.table, false));
        let static_keys = (0..self.keys.static_len())
            .filter_map(|index| u8::try_from(index).ok())
            .filter_map(|index| Some(meta(&self.keys.address(index)?, self.keys.role(index).writable())));

        let mut writable = self.keys.loaded_writable.iter();
        let mut readonly = self.keys.loaded_readonly.iter();
        let loaded = self.lookups.iter().flat_map(|lookup| {
            let writable_keys: Vec<Meta> =
                writable.by_ref().take(lookup.writable.len()).map(|key| meta(key, true)).collect();
            let readonly_keys: Vec<Meta> =
                readonly.by_ref().take(lookup.readonly.len()).map(|key| meta(key, false)).collect();

            writable_keys.into_iter().chain(readonly_keys)
        });

        tables.chain(static_keys).chain(loaded).collect()
    }
}

/// A stored instruction with the keys that resolve its indexes.
struct Resolved<'k, 'd> {
    keys: &'k Keys<'d>,
    program: Address,
    instruction: &'k StoredInstruction<'d>,
}

impl MessageInstruction for Resolved<'_, '_> {
    fn program(&self) -> Address {
        self.program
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

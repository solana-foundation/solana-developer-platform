//! The intent that a vault transaction's first stored check holds (`DESIGN.md`, 4.7.1): a stated
//! flow's intent, or the intent of its one segment. A vote takes it as its witness, so the service
//! reads it from the transaction's account and searches no history.
//!
//! The account is Squads' `VaultTransaction` in borsh: the discriminator, the multisig, the creator,
//! the index, three bumps, and the ephemeral signers' bumps, then the message: three counts, the
//! keys, the instructions, and the address table lookups.

use sdp_intents_engine::{ExpandedCheck, LookupTable, MessageKey, ResolvedKeys, StoredSegment, TableLookup};
use sdp_intents_spec::{AccountRole, Address};

use crate::SQUADS_BUILDER_PROGRAM;

const VAULT_TRANSACTION_DISCRIMINATOR: [u8; 8] = [0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf];

/// Why the account holds no stored intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoStoredIntent {
    NotVaultTransaction,
    /// The caller passed no table that the message loads keys from, or the table lacks a key.
    MissingTable,
    /// The first instruction is no check: the transaction was proposed outside the registry.
    Unchecked,
    BadCheck,
}

/// The lookup tables that the stored message of the vault transaction loads keys from, in order.
pub fn stored_tables(data: &[u8]) -> Result<Vec<Address>, NoStoredIntent> {
    let message = StoredMessage::read(data).ok_or(NoStoredIntent::NotVaultTransaction)?;

    Ok(message.lookups.iter().map(|lookup| lookup.table).collect())
}

/// The witness intent of the vault transaction whose account data is `data`. `tables` holds each
/// table of [`stored_tables`].
pub fn stored_intent(data: &[u8], tables: &[LookupTable<'_>]) -> Result<Vec<u8>, NoStoredIntent> {
    let message = StoredMessage::read(data).ok_or(NoStoredIntent::NotVaultTransaction)?;
    let keys = message.resolve(tables)?;
    let first = message.first.ok_or(NoStoredIntent::Unchecked)?;
    let program = keys.get(first.program).ok_or(NoStoredIntent::NotVaultTransaction)?;

    if program.address != SQUADS_BUILDER_PROGRAM || StoredSegment::of(first.data).is_none() {
        return Err(NoStoredIntent::Unchecked);
    }

    let accounts: Vec<Address> = first
        .accounts
        .iter()
        .map(|index| keys.get(*index).map(|key| key.address))
        .collect::<Option<_>>()
        .ok_or(NoStoredIntent::BadCheck)?;
    let expanded = ExpandedCheck::read(first.data, &accounts).map_err(|_| NoStoredIntent::BadCheck)?;
    let check = expanded.check().map_err(|_| NoStoredIntent::BadCheck)?;

    Ok(check.witness_intent().to_vec())
}

/// The static keys of a stored message, its first instruction, and its lookups.
struct StoredMessage<'d> {
    keys: Vec<MessageKey>,
    first: Option<StoredInstruction<'d>>,
    lookups: Vec<StoredLookup<'d>>,
}

struct StoredInstruction<'d> {
    program: u8,
    accounts: &'d [u8],
    data: &'d [u8],
}

struct StoredLookup<'d> {
    table: Address,
    writable: &'d [u8],
    readonly: &'d [u8],
}

impl<'d> StoredMessage<'d> {
    fn read(data: &'d [u8]) -> Option<Self> {
        let mut reader = Reader(data);

        if reader.take(8)? != VAULT_TRANSACTION_DISCRIMINATOR {
            return None;
        }

        reader.take(32 + 32 + 8 + 3)?;
        reader.list(1)?;
        let [signers, writable_signers, writable_non_signers] = *reader.take(3)?.first_chunk::<3>()?;
        let role = |index: usize| {
            let signer = index < usize::from(signers);
            let writable = match index.checked_sub(usize::from(signers)) {
                None => index < usize::from(writable_signers),
                Some(non_signer) => non_signer < usize::from(writable_non_signers),
            };

            AccountRole::new(writable, signer)
        };
        let keys = reader.list(32)?.as_chunks::<32>().0;
        let keys = keys.iter().enumerate().map(|(index, key)| MessageKey { address: Address(*key), role: role(index) });
        let keys = keys.collect();

        let instructions = reader.u32()?;
        let first = match instructions {
            0 => None,
            _ => Some(StoredInstruction { program: reader.byte()?, accounts: reader.list(1)?, data: reader.list(1)? }),
        };

        // The rest of the instructions come before the lookups.
        for _ in 1..instructions {
            reader.byte()?;
            reader.list(1)?;
            reader.list(1)?;
        }

        let lookups = (0..reader.u32()?)
            .map(|_| {
                let table = Address(*reader.take(32)?.first_chunk::<32>()?);

                Some(StoredLookup { table, writable: reader.list(1)?, readonly: reader.list(1)? })
            })
            .collect::<Option<_>>()?;

        Some(Self { keys, first, lookups })
    }

    /// Every key of the message by account index, with each lookup's keys from its table.
    fn resolve(&self, tables: &[LookupTable<'_>]) -> Result<ResolvedKeys, NoStoredIntent> {
        let lookups = self
            .lookups
            .iter()
            .map(|lookup| {
                let table = tables.iter().find(|table| table.address == lookup.table);
                let table = table.ok_or(NoStoredIntent::MissingTable)?;

                Ok(TableLookup { addresses: table.addresses, writable: lookup.writable, readonly: lookup.readonly })
            })
            .collect::<Result<Vec<_>, NoStoredIntent>>()?;

        ResolvedKeys::resolve(self.keys.iter().copied(), &lookups).map_err(|_| NoStoredIntent::MissingTable)
    }
}

struct Reader<'d>(&'d [u8]);

impl<'d> Reader<'d> {
    fn take(&mut self, len: usize) -> Option<&'d [u8]> {
        let (taken, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;

        Some(taken)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1)?.first().copied()
    }

    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(*self.take(4)?.first_chunk::<4>()?))
    }

    /// A borsh length, then `item_len` bytes for each item.
    fn list(&mut self, item_len: usize) -> Option<&'d [u8]> {
        let count = usize::try_from(self.u32()?).ok()?;

        self.take(count.checked_mul(item_len)?)
    }
}

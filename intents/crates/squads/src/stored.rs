//! The intent that a vault transaction's first stored check holds (`DESIGN.md`, 4.7.1): a stated
//! flow's intent, or the intent of its one segment. A vote takes it as its witness, so the service
//! reads it from the transaction's account and searches no history.
//!
//! The account is Squads' `VaultTransaction` in borsh: the discriminator, the multisig, the creator,
//! the index, three bumps, and the ephemeral signers' bumps, then the message: three counts, the
//! keys, the instructions, and the address table lookups.

use sdp_intents_engine::{ExpandedCheck, StoredSegment};
use sdp_intents_spec::Address;

use crate::SQUADS_BUILDER_PROGRAM;

const VAULT_TRANSACTION_DISCRIMINATOR: [u8; 8] = [0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf];

/// Why the account holds no stored intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoStoredIntent {
    NotVaultTransaction,
    /// The message loads keys from lookup tables, which a proposal through the registry never does.
    LoadsTables,
    /// The first instruction is no check: the transaction was proposed outside the registry.
    Unchecked,
    BadCheck,
}

/// The witness intent of the vault transaction whose account data is `data`.
pub fn stored_intent(data: &[u8]) -> Result<Vec<u8>, NoStoredIntent> {
    let message = StoredMessage::read(data).ok_or(NoStoredIntent::NotVaultTransaction)?;

    if message.loads_tables {
        return Err(NoStoredIntent::LoadsTables);
    }

    let first = message.first.ok_or(NoStoredIntent::Unchecked)?;
    let program = message.keys.get(usize::from(first.program)).ok_or(NoStoredIntent::NotVaultTransaction)?;

    if *program != SQUADS_BUILDER_PROGRAM || StoredSegment::of(first.data).is_none() {
        return Err(NoStoredIntent::Unchecked);
    }

    let accounts: Vec<Address> = first
        .accounts
        .iter()
        .map(|index| message.keys.get(usize::from(*index)).copied())
        .collect::<Option<_>>()
        .ok_or(NoStoredIntent::BadCheck)?;
    let expanded = ExpandedCheck::read(first.data, &accounts).map_err(|_| NoStoredIntent::BadCheck)?;
    let check = expanded.check().map_err(|_| NoStoredIntent::BadCheck)?;

    Ok(check.witness_intent().to_vec())
}

/// The keys of a stored message, its first instruction, and whether it loads keys from tables.
struct StoredMessage<'d> {
    keys: Vec<Address>,
    first: Option<StoredInstruction<'d>>,
    loads_tables: bool,
}

struct StoredInstruction<'d> {
    program: u8,
    accounts: &'d [u8],
    data: &'d [u8],
}

impl<'d> StoredMessage<'d> {
    fn read(data: &'d [u8]) -> Option<Self> {
        let mut reader = Reader(data);

        if reader.take(8)? != VAULT_TRANSACTION_DISCRIMINATOR {
            return None;
        }

        reader.take(32 + 32 + 8 + 3)?;
        reader.list(1)?;
        reader.take(3)?;
        let keys = reader.list(32)?.as_chunks::<32>().0.iter().copied().map(Address).collect();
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

        Some(Self { keys, first, loads_tables: reader.u32()? != 0 })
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

//! The Squads v4 instructions that the builder returns, and the Squads v4 accounts that it reads, in
//! place. Each account is an Anchor account in borsh: an 8-byte discriminator, then its fields in
//! order (`Squads-Protocol/v4`, `programs/squads_multisig_program/src/state`).

use pinocchio::address::Address;
use sdp_intents_engine::program_address;
use sdp_intents_spec::Address as SpecAddress;

use crate::refusal::Refusal;

pub const SQUADS: Address = Address::from_str_const("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");

/// `proposal_approve` with no memo.
pub const PROPOSAL_APPROVE: [u8; 9] = [0x90, 0x25, 0xa4, 0x88, 0xbc, 0xd8, 0x2a, 0xf8, 0];
pub const VAULT_TRANSACTION_EXECUTE: [u8; 8] = [0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab];
pub const VAULT_TRANSACTION_CREATE: [u8; 8] = [0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3];
pub const PROPOSAL_CREATE: [u8; 8] = [0xdc, 0x3c, 0x49, 0xe0, 0x1e, 0x6c, 0x4f, 0x9f];
pub const CONFIG_TRANSACTION_EXECUTE: [u8; 8] = [0x72, 0x92, 0xf4, 0xbd, 0xfc, 0x8c, 0x24, 0x28];

const MULTISIG_DISCRIMINATOR: [u8; 8] = [0xe0, 0x74, 0x79, 0xba, 0x44, 0xa1, 0x4f, 0xec];
const PROPOSAL_DISCRIMINATOR: [u8; 8] = [0x1a, 0x5e, 0xbd, 0xbb, 0x74, 0x88, 0x35, 0x21];
const VAULT_TRANSACTION_DISCRIMINATOR: [u8; 8] = [0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf];

/// `Permission::Initiate` in a member's mask.
pub const INITIATE: u8 = 1;
/// `Permission::Vote` in a member's mask.
pub const VOTE: u8 = 1 << 1;
/// `Permission::Execute` in a member's mask.
pub const EXECUTE: u8 = 1 << 2;
/// The mask of an address that is no member.
const NO_PERMISSIONS: u8 = 0;
/// `ProposalStatus::Active`, the only status that takes a vote.
pub const ACTIVE: u8 = 1;
/// `ProposalStatus::Approved`, the only status that executes.
pub const APPROVED: u8 = 3;

/// Borsh read from the front of an account's data, past its discriminator.
pub struct Reader<'d>(&'d [u8]);

impl<'d> Reader<'d> {
    pub fn account(data: &'d [u8], discriminator: [u8; 8]) -> Result<Self, Refusal> {
        let (found, rest) = data.split_first_chunk::<8>().ok_or(Refusal::NotSquads)?;

        match *found == discriminator {
            true => Ok(Self(rest)),
            false => Err(Refusal::NotSquads),
        }
    }

    pub fn take(&mut self, len: usize) -> Result<&'d [u8], Refusal> {
        let (taken, rest) = self.0.split_at_checked(len).ok_or(Refusal::BadAccount)?;
        self.0 = rest;

        Ok(taken)
    }

    pub fn array<const N: usize>(&mut self) -> Result<&'d [u8; N], Refusal> {
        self.take(N)?.first_chunk::<N>().ok_or(Refusal::BadAccount)
    }

    pub fn byte(&mut self) -> Result<u8, Refusal> {
        let [byte] = *self.array()?;

        Ok(byte)
    }

    pub fn address(&mut self) -> Result<&'d [u8; 32], Refusal> {
        self.array()
    }

    pub fn u32(&mut self) -> Result<u32, Refusal> {
        Ok(u32::from_le_bytes(*self.array()?))
    }

    pub fn u64(&mut self) -> Result<u64, Refusal> {
        Ok(u64::from_le_bytes(*self.array()?))
    }

    /// A borsh length, then `item_len` bytes for each item.
    pub fn list(&mut self, item_len: usize) -> Result<&'d [u8], Refusal> {
        let count = usize::try_from(self.u32()?).map_err(|_| Refusal::BadAccount)?;

        self.take(count.checked_mul(item_len).ok_or(Refusal::BadAccount)?)
    }
}

/// The multisig's time lock, its stale index, after which a proposal can take votes, and the
/// permissions of `member`, which are none for an address that is no member.
pub struct Multisig {
    pub time_lock: u32,
    /// The index of the multisig's last transaction. The next one takes the index after it.
    pub transaction_index: u64,
    pub stale_transaction_index: u64,
    pub member_permissions: u8,
    pub members: usize,
}

/// The data length of a multisig with `members` members: the fixed fields, the largest rent
/// collector, then the members. Squads grows a multisig to fit its members before it adds one.
pub fn multisig_len(members: usize) -> usize {
    MULTISIG_FIXED_LEN.saturating_add(members.saturating_mul(MEMBER_LEN))
}

/// The discriminator, the create key, the config authority, the threshold, the time lock, the
/// two indexes, the rent collector, the bump, and the members' length.
const MULTISIG_FIXED_LEN: usize = 8 + 32 + 32 + 2 + 4 + 8 + 8 + 33 + 1 + 4;
const MEMBER_LEN: usize = 33;

impl Multisig {
    /// The create key, the config authority, the threshold, the time lock, the transaction index,
    /// the stale index, the optional rent collector, the bump, then the members.
    pub fn read(data: &[u8], member: &Address) -> Result<Self, Refusal> {
        let mut reader = Reader::account(data, MULTISIG_DISCRIMINATOR)?;
        reader.take(32 + 32 + 2)?;
        let time_lock = reader.u32()?;
        let transaction_index = reader.u64()?;
        let stale_transaction_index = reader.u64()?;

        if reader.byte()? == 1 {
            reader.address()?;
        }

        reader.byte()?;
        let members = reader.list(MEMBER_LEN)?.as_chunks::<MEMBER_LEN>().0;
        let member_permissions = members.iter().find_map(|entry| {
            let (key, mask) = entry.split_at(32);

            (key == member.as_ref()).then(|| mask.first().copied()).flatten()
        });

        let member_permissions = member_permissions.unwrap_or(NO_PERMISSIONS);

        Ok(Self { time_lock, transaction_index, stale_transaction_index, member_permissions, members: members.len() })
    }
}

/// A proposal's multisig, its transaction index, and its status. Every status but `Executing`
/// holds the time it began.
pub struct Proposal<'d> {
    pub multisig: &'d [u8; 32],
    pub transaction_index: u64,
    pub status: u8,
    pub status_since: Option<i64>,
}

impl<'d> Proposal<'d> {
    pub fn read(data: &'d [u8]) -> Result<Self, Refusal> {
        let mut reader = Reader::account(data, PROPOSAL_DISCRIMINATOR)?;
        let multisig = reader.address()?;
        let transaction_index = reader.u64()?;
        let status = reader.byte()?;
        let status_since = match status {
            EXECUTING => None,
            _ => Some(i64::from_le_bytes(*reader.array()?)),
        };

        Ok(Self { multisig, transaction_index, status, status_since })
    }
}

/// `ProposalStatus::Executing`, a status that Squads no longer sets, and the only one with no time.
const EXECUTING: u8 = 4;

/// A vault transaction's multisig, its index, its bumps, and the message that it stores.
pub struct VaultTransaction<'d> {
    pub multisig: &'d [u8; 32],
    pub index: u64,
    pub bump: u8,
    pub vault_index: u8,
    pub vault_bump: u8,
    pub ephemeral_signer_bumps: &'d [u8],
    pub message: Reader<'d>,
}

impl<'d> VaultTransaction<'d> {
    /// The multisig, the creator, the index, three bumps, and the ephemeral signers' bumps come
    /// before the message.
    pub fn read(data: &'d [u8]) -> Result<Self, Refusal> {
        let mut reader = Reader::account(data, VAULT_TRANSACTION_DISCRIMINATOR)?;
        let multisig = reader.address()?;
        reader.address()?;
        let index = reader.u64()?;
        let [bump, vault_index, vault_bump] = *reader.array()?;
        let ephemeral_signer_bumps = reader.list(1)?;

        Ok(Self { multisig, index, bump, vault_index, vault_bump, ephemeral_signer_bumps, message: reader })
    }

    /// Whether `address` is this transaction's account. Squads stores canonical bumps, so each
    /// address derives with one hash.
    pub fn is_at(&self, address: &SpecAddress) -> bool {
        let index = self.index.to_le_bytes();
        let seeds: [&[u8]; 4] = [SEED_PREFIX, self.multisig, SEED_TRANSACTION, &index];

        program_address(&seeds, self.bump, &SQUADS_SPEC) == Some(*address)
    }

    /// The ephemeral signer that binds a stored check to the transaction at `address`.
    pub fn binding_signer(&self, address: &SpecAddress) -> Result<SpecAddress, Refusal> {
        let bump = *self.ephemeral_signer_bumps.get(usize::from(BINDING_SIGNER)).ok_or(Refusal::NotBindable)?;
        let seeds: [&[u8]; 4] = [SEED_PREFIX, &address.0, SEED_EPHEMERAL_SIGNER, &[BINDING_SIGNER]];

        program_address(&seeds, bump, &SQUADS_SPEC).ok_or(Refusal::BadAccount)
    }

    /// The vault that signs the transaction's instructions.
    pub fn vault(&self) -> Result<SpecAddress, Refusal> {
        let seeds: [&[u8]; 4] = [SEED_PREFIX, self.multisig, SEED_VAULT, &[self.vault_index]];

        program_address(&seeds, self.vault_bump, &SQUADS_SPEC).ok_or(Refusal::BadAccount)
    }
}

const SQUADS_SPEC: SpecAddress = SpecAddress(SQUADS.to_bytes());

/// The seeds of Squads' program addresses (`Squads-Protocol/v4`, `programs/squads_multisig_program/src/state/seeds.rs`).
pub const SEED_PREFIX: &[u8] = b"multisig";
pub const SEED_TRANSACTION: &[u8] = b"transaction";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_EPHEMERAL_SIGNER: &[u8] = b"ephemeral_signer";

/// The ephemeral signer that binds a stored `verify_intent_v1` to the transaction that runs it.
pub const BINDING_SIGNER: u8 = 0;

#[cfg(test)]
mod tests {
    use sdp_intents_builder::payer::{takes_payer, PayerProgram, SquadsV4};

    use super::*;

    /// The builder library states Squads' funder slots by these discriminators.
    #[test]
    fn the_funder_slots_are_those_of_the_squads_instructions() {
        assert_eq!(SquadsV4::ID, SQUADS);
        assert!(takes_payer::<SquadsV4>(&VAULT_TRANSACTION_CREATE, 3));
        assert!(takes_payer::<SquadsV4>(&PROPOSAL_CREATE, 3));
        assert!(takes_payer::<SquadsV4>(&CONFIG_TRANSACTION_EXECUTE, 4));
        assert!(!takes_payer::<SquadsV4>(&PROPOSAL_CREATE, 2));
    }

    #[test]
    fn a_multisig_holds_its_fixed_fields_then_its_members() {
        assert_eq!(multisig_len(2), 198);
    }
}

//! An intent that a program runs as its PDA (`DESIGN.md`, 4.7). The registry's `check_intent`, or
//! `check_intent_message`, proves that the instructions are what the implementation builds for the
//! intent. The program then runs them in order, and signs only for its PDA. Last,
//! `check_intent_after` checks the postconditions against the guarded accounts' state before the
//! run, which the program reads itself. The bunker and SDP's ring program both run intents so.
//!
//! The accounts are the check's, in its order: six fixed accounts, then the accounts that the
//! instructions name by index, then any account that only the registry reads. The check's data is
//! the registry instruction's data as it is, and the instructions are its last argument.

#![no_std]

extern crate alloc;

mod check_data;
mod error;
mod recent;

use alloc::vec::Vec;

use pinocchio::cpi::{get_return_data, invoke_signed_with_slice, Seed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::{AccountView, Address, ProgramResult};
use sdp_intents_spec::builder::{IndexedInstruction, IndexedInstructions};

pub use check_data::CheckData;
pub use error::InnerError;
pub use recent::{slot_hash, SLOT_HASHES};

pub const REGISTRY: Address = Address::from_str_const("9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp");

/// The check's fee payer, rent payer, two indexes, and two versions.
const CHECK_FIXED_ACCOUNTS: usize = 6;
/// The guards read no byte past a token account's Token-2022 account type, at 165
/// (`crates/lighthouse/src/guards.rs`). A guarded account can be far larger.
const GUARDED_PREFIX: usize = 166;

pub struct InnerIntent<'a> {
    pub accounts: &'a [AccountView],
    pub check: &'a [u8],
    /// The program that runs the intent, which no instruction of the intent may call.
    pub caller: &'a Address,
}

impl InnerIntent<'_> {
    /// The fee payer and the rent payer of the check.
    pub fn payers(&self) -> Result<[&Address; 2], InnerError> {
        match self.accounts {
            [fee_payer, rent_payer, ..] => Ok([fee_payer.address(), rent_payer.address()]),
            _ => Err(InnerError::WrongAccount),
        }
    }

    /// Calls `check_intent` with the check's data.
    pub fn check(&self) -> ProgramResult {
        if self.check.get(..8) != Some(&discriminator(b"global:check_intent")[..]) {
            return Err(InnerError::WrongCheck.into());
        }

        self.call_registry(self.check)
    }

    /// Calls `check_intent_message` with the check's data, and returns the intent's part of the
    /// message that the registry rendered. `bunker_owner` is the owner of the bunker that acts for
    /// the signer, whose vault the message then names as `your bunker vault`.
    pub fn checked_text(&self, bunker_owner: Option<&Address>) -> Result<Vec<u8>, pinocchio::error::ProgramError> {
        if self.check.get(..8) != Some(&discriminator(b"global:check_intent_message")[..]) {
            return Err(InnerError::WrongCheck.into());
        }

        self.call_registry(&message_data(self.check, bunker_owner))?;

        match get_return_data() {
            Some(returned) if *returned.program_id() == REGISTRY => Ok(returned.as_slice().to_vec()),
            _ => Err(InnerError::NoText.into()),
        }
    }

    /// Calls `check_intent_digest` with the check's data, and returns the SHA-256 of the intent's
    /// part of the message that the registry rendered, as [`Self::checked_text`] renders it.
    pub fn checked_digest(&self, bunker_owner: Option<&Address>) -> Result<[u8; 32], pinocchio::error::ProgramError> {
        if self.check.get(..8) != Some(&discriminator(b"global:check_intent_digest")[..]) {
            return Err(InnerError::WrongCheck.into());
        }

        self.call_registry(&message_data(self.check, bunker_owner))?;

        match get_return_data() {
            Some(returned) if *returned.program_id() == REGISTRY => {
                returned.as_slice().try_into().map_err(|_| InnerError::NoText.into())
            }
            _ => Err(InnerError::NoText.into()),
        }
    }

    /// Runs the checked instructions as the PDA of `signer_seeds`, then `check_intent_after`.
    pub fn run(&self, data: &CheckData<'_>, signer_seeds: &[&[u8]]) -> ProgramResult {
        let indexed = self.accounts.get(CHECK_FIXED_ACCOUNTS..).ok_or(InnerError::WrongAccount)?;
        let guarded = indexed.get(data.guarded_range()?).ok_or(InnerError::WrongAccount)?;
        let before = snapshot(guarded)?;

        for instruction in IndexedInstructions::parse(data.instructions).map_err(|_| InnerError::BadData)? {
            let instruction = instruction.map_err(|_| InnerError::BadData)?;
            self.invoke(&instruction, indexed, signer_seeds)?;
        }

        let after_data = [
            &discriminator(b"global:check_intent_after")[..],
            self.check.get(8..).ok_or(InnerError::BadData)?,
            &u32::try_from(before.len()).map_err(|_| InnerError::BadData)?.to_le_bytes(),
            &before,
        ]
        .concat();

        self.call_registry(&after_data)
    }

    fn call_registry(&self, data: &[u8]) -> ProgramResult {
        let metas: Vec<InstructionAccount<'_>> =
            self.accounts.iter().map(|view| InstructionAccount::new(view.address(), false, view.is_signer())).collect();
        let instruction = InstructionView { program_id: &REGISTRY, accounts: &metas, data };

        invoke_signed_with_slice(&instruction, self.accounts, &[])
    }

    /// An instruction may not call the program that runs the intent, so an intent cannot act as it.
    fn invoke(
        &self,
        instruction: &IndexedInstruction<'_>,
        indexed: &[AccountView],
        signer_seeds: &[&[u8]],
    ) -> ProgramResult {
        let view = |index: u8| indexed.get(usize::from(index)).ok_or(InnerError::WrongAccount);
        let program = view(instruction.program)?.address();

        if program == self.caller {
            return Err(InnerError::CallsCaller.into());
        }

        let views =
            instruction.accounts.iter().map(|meta| view(meta.account).copied()).collect::<Result<Vec<_>, _>>()?;
        let metas = instruction
            .accounts
            .iter()
            .zip(&views)
            .map(|(meta, view)| {
                let role = meta.role().map_err(|_| InnerError::BadData)?;

                Ok(InstructionAccount::new(view.address(), role.writable(), role.signer()))
            })
            .collect::<Result<Vec<_>, InnerError>>()?;
        let cpi = InstructionView { program_id: program, accounts: &metas, data: instruction.data };
        let seeds: Vec<Seed<'_>> = signer_seeds.iter().map(|seed| Seed::from(*seed)).collect();

        invoke_signed_with_slice(&cpi, &views, &[Signer::from(seeds.as_slice())])
    }
}

/// Each guarded account's owner, lamports, a `u16` data length, and the first [`GUARDED_PREFIX`]
/// bytes of its data, as `check_intent_after` reads them.
/// The check's data, then the bunker's owner as a borsh `Option`, as the registry's message calls take
/// them. The caller checked that the check's data holds nothing after its arguments.
fn message_data(check: &[u8], bunker_owner: Option<&Address>) -> Vec<u8> {
    match bunker_owner {
        Some(owner) => [check, &[1], owner.as_ref()].concat(),
        None => [check, &[0]].concat(),
    }
}

fn snapshot(guarded: &[AccountView]) -> Result<Vec<u8>, pinocchio::error::ProgramError> {
    guarded.iter().try_fold(Vec::new(), |mut bytes, view| {
        let data = view.try_borrow()?;
        let prefix = data.get(..GUARDED_PREFIX).unwrap_or(&data);
        let len = u16::try_from(prefix.len()).map_err(|_| InnerError::BadData)?;
        bytes.extend_from_slice(view.owner().as_ref());
        bytes.extend_from_slice(&view.lamports().to_le_bytes());
        bytes.extend_from_slice(&len.to_le_bytes());
        bytes.extend_from_slice(prefix);

        Ok(bytes)
    })
}

/// The first 8 bytes of the SHA-256 of `name`, as Anchor names an instruction.
pub fn discriminator(name: &[u8]) -> [u8; 8] {
    let digest = solana_sha256_hasher::hash(name).to_bytes();
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

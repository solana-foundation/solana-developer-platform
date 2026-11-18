//! The build of a stated intent whose recipe is a program: the planner simulates the intent's builder
//! and passes its result as `{builder.intent}`. A builder under CPI returns only a hash, so this
//! builder calls the intent's builder with the vault as the rent payer, and accepts the planner's
//! instructions only when their hash is the one it returns.
//!
//! The build is the instruction section as the intent's builder writes it, with the rent payer as
//! the placeholder, then the builder's bumps, then the accounts of its last `MoreAccounts` round,
//! each list behind a `u32` count. It is empty for a static recipe.

use alloc::vec::Vec;

use pinocchio::account::AccountView;
use pinocchio::cpi::{get_return_data, invoke_with_slice};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use sdp_intents_engine::Recipe;
use sdp_intents_spec::builder::{HashedReady, PAYER_RENT_PLACEHOLDER};
use sdp_intents_spec::{AccountRole, Address};

use crate::propose::{BuiltInstruction, Inner, ViewChain};
use crate::refusal::{Refusal, Stop};

const HEADER_LEN: usize = 32 + 1 + 2;
const META_LEN: usize = 32 + 1;

/// The planner's build, read in place.
pub struct StatedBuild<'d> {
    section: &'d [u8],
    bumps: &'d [u8],
    pub extra_accounts: Vec<Address>,
}

impl<'d> StatedBuild<'d> {
    pub fn read(bytes: &'d [u8]) -> Result<Self, Refusal> {
        let mut rest = bytes;
        let mut list = |item_len: usize| -> Result<&'d [u8], Refusal> {
            let (count, tail) = rest.split_first_chunk::<4>().ok_or(Refusal::BadBuild)?;
            let len = usize::try_from(u32::from_le_bytes(*count))
                .ok()
                .and_then(|count| count.checked_mul(item_len))
                .ok_or(Refusal::BadBuild)?;
            let (items, tail) = tail.split_at_checked(len).ok_or(Refusal::BadBuild)?;
            rest = tail;

            Ok(items)
        };
        let section = list(1)?;
        let bumps = list(1)?;
        let (extra, []) = list(32)?.as_chunks::<32>() else { return Err(Refusal::BadBuild) };
        let extra_accounts = extra.iter().map(|address| Address(*address)).collect();

        match rest.is_empty() {
            true => Ok(Self { section, bumps, extra_accounts }),
            false => Err(Refusal::BadBuild),
        }
    }

    /// The builder's bumps as a borsh `Vec<u8>`, which the engine states for its call.
    pub fn bumps(&self) -> &'d [u8] {
        self.bumps
    }

    /// Calls the intent's builder by CPI, and returns the planner's instructions with the vault in
    /// place of the placeholder once their hash is the builder's, with the builder's outputs.
    pub fn checked(&self, recipe: &Recipe<'_>, chain: &ViewChain<'_>, vault: &AccountView) -> Result<Inner, Stop> {
        let vault_address = Address(vault.address().to_bytes());
        let section = with_rent_payer(self.section, &vault_address)?;

        let call = recipe.builder_call(chain, &self.extra_accounts).map_err(|_| Refusal::BadIntent)?;
        let program = pinocchio::address::Address::new_from_array(call.program.0);
        let data = call.data().try_fold(Vec::new(), |mut data, segment| {
            data.extend_from_slice(segment.map_err(|_| Refusal::BadIntent)?.as_slice());

            Ok::<Vec<u8>, Refusal>(data)
        })?;
        let views = call
            .accounts()
            .map(|account| account.ok().and_then(|account| chain.view(account.address)).ok_or(Refusal::BadIntent))
            .chain(core::iter::once(Ok(vault)))
            .collect::<Result<Vec<&AccountView>, Refusal>>()?;

        let metas: Vec<InstructionAccount<'_>> =
            views.iter().map(|view| InstructionAccount::readonly(view.address())).collect();
        invoke_with_slice(&InstructionView { program_id: &program, data: &data, accounts: &metas }, &views)?;

        let returned =
            get_return_data().filter(|returned| *returned.program_id() == program).ok_or(Refusal::BadBuild)?;
        let hashed = HashedReady::parse(returned.as_slice()).map_err(|_| Refusal::BadBuild)?;
        let matches = hashed.signers.is_empty()
            && hashed.fixed.instructions_hash == solana_sha256_hasher::hashv(&[&section]).to_bytes();

        match matches {
            true => Ok(Inner { instructions: read_section(&section)?, outputs: hashed.outputs.to_vec() }),
            false => Err(Refusal::BadBuild.into()),
        }
    }
}

/// The section with the vault in each account that names the placeholder, as the builder hashes it
/// in hashed mode.
fn with_rent_payer(section: &[u8], vault: &Address) -> Result<Vec<u8>, Refusal> {
    let mut placed = section.to_vec();
    let mut at = 0usize;

    while at < placed.len() {
        let header = placed.get(at..).and_then(|rest| rest.first_chunk::<HEADER_LEN>()).ok_or(Refusal::BadBuild)?;
        let [num_accounts, low, high] = *header.last_chunk::<3>().ok_or(Refusal::BadBuild)?;
        let metas_start = at.checked_add(HEADER_LEN).ok_or(Refusal::BadBuild)?;

        for meta in 0..usize::from(num_accounts) {
            let start = meta.checked_mul(META_LEN).and_then(|offset| offset.checked_add(metas_start));
            let address = start.and_then(|start| placed.get_mut(start..)).and_then(<[u8]>::first_chunk_mut::<32>);
            let address = address.ok_or(Refusal::BadBuild)?;

            if *address == PAYER_RENT_PLACEHOLDER.0 {
                *address = vault.0;
            }
        }

        let metas_len = usize::from(num_accounts).checked_mul(META_LEN).ok_or(Refusal::BadBuild)?;
        let data_len = usize::from(u16::from_le_bytes([low, high]));
        at = metas_start.checked_add(metas_len).and_then(|end| end.checked_add(data_len)).ok_or(Refusal::BadBuild)?;
    }

    Ok(placed)
}

/// The instructions of a section: each header, its account metas, and its data.
fn read_section(mut bytes: &[u8]) -> Result<Vec<BuiltInstruction>, Stop> {
    let mut instructions = Vec::new();

    while !bytes.is_empty() {
        let (header, rest) = bytes.split_first_chunk::<HEADER_LEN>().ok_or(Refusal::BadBuild)?;
        let (program, counts) = header.split_first_chunk::<32>().ok_or(Refusal::BadBuild)?;
        let [num_accounts, low, high] = *counts.first_chunk::<3>().ok_or(Refusal::BadBuild)?;
        let metas_len = usize::from(num_accounts).checked_mul(META_LEN).ok_or(Refusal::BadBuild)?;
        let (metas, rest) = rest.split_at_checked(metas_len).ok_or(Refusal::BadBuild)?;
        let (data, rest) =
            rest.split_at_checked(usize::from(u16::from_le_bytes([low, high]))).ok_or(Refusal::BadBuild)?;

        let accounts = metas
            .as_chunks::<META_LEN>()
            .0
            .iter()
            .map(|meta| {
                let (address, role) = meta.split_first_chunk::<32>().ok_or(Refusal::BadBuild)?;
                let role = role.first().and_then(|role| AccountRole::try_from(*role).ok()).ok_or(Refusal::BadBuild)?;

                Ok((Address(*address), role))
            })
            .collect::<Result<Vec<_>, Refusal>>()?;

        instructions.push(BuiltInstruction::new(Address(*program), accounts, data.to_vec()));
        bytes = rest;
    }

    Ok(instructions)
}

//! The build of a stated intent whose recipe is a program: the planner simulates the intent's builder
//! and passes its result as `{builder.intent}` (`sdp_intents_spec::builder::StatedBuild`). A builder
//! under CPI returns only a hash, so this builder calls the intent's builder with the vault as the
//! rent payer, and accepts the planner's instructions and outputs only when they are the ones that
//! it returns.

use alloc::vec::Vec;

use pinocchio::account::AccountView;
use pinocchio::cpi::{get_return_data, invoke_with_slice};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use sdp_intents_engine::Recipe;
use sdp_intents_spec::builder::{HashedReady, StatedBuild, PAYER_RENT_PLACEHOLDER};
use sdp_intents_spec::{AccountRole, Address};

use crate::compile::BuiltInstruction;
use crate::refusal::{Refusal, Stop};
use crate::stated_intent::Inner;
use crate::view_chain::ViewChain;

const HEADER_LEN: usize = 32 + 1 + 2;
const META_LEN: usize = 32 + 1;

/// The accounts of the build's last `MoreAccounts` round.
pub fn extra_accounts(build: &StatedBuild<'_>) -> Vec<Address> {
    build.extra_accounts.iter().map(|address| Address(*address)).collect()
}

/// Calls the intent's builder by CPI, and returns the planner's instructions with the vault in place
/// of the placeholder once their hash and the outputs are the builder's.
pub fn checked(
    build: &StatedBuild<'_>,
    recipe: &Recipe<'_>,
    chain: &ViewChain<'_>,
    vault: &AccountView,
) -> Result<Inner, Stop> {
    let vault_address = Address(vault.address().to_bytes());
    let section = with_rent_payer(build.section, &vault_address)?;

    let extra = extra_accounts(build);
    let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;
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

    let returned = get_return_data().filter(|returned| *returned.program_id() == program).ok_or(Refusal::BadBuild)?;
    let hashed = HashedReady::parse(returned.as_slice()).map_err(|_| Refusal::BadBuild)?;
    let matches = hashed.signers.is_empty()
        && hashed.outputs == build.outputs
        && hashed.fixed.instructions_hash == solana_sha256_hasher::hashv(&[&section]).to_bytes();

    match matches {
        true => Ok(Inner { instructions: read_section(&section)?, outputs: hashed.outputs.to_vec() }),
        false => Err(Refusal::BadBuild.into()),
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

        instructions.push(BuiltInstruction { program: Address(*program), accounts, data: data.to_vec() });
        bytes = rest;
    }

    Ok(instructions)
}

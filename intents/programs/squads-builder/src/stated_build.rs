//! The build of a stated intent whose recipe is a program: the planner simulates the intent's builder
//! and passes its result as `{builder.intent}` (`sdp_intents_spec::builder::StatedBuild`). The
//! registry checks the build against the intent's builder, with the vault as the stated payer, so this
//! builder uses it as it is. The build names each address of its instructions by a reference into
//! that call (`sdp_intents_spec::builder::CompactSection`).

use alloc::vec::Vec;

use sdp_intents_builder::stated::expand_section;
use sdp_intents_engine::Recipe;
use sdp_intents_spec::builder::StatedBuild;
use sdp_intents_spec::{AccountRole, Address};

use crate::compile::BuiltInstruction;
use crate::refusal::{Refusal, Stop};
use crate::view_chain::ViewChain;

const HEADER_LEN: usize = 32 + 1 + 2;
const META_LEN: usize = 32 + 1;

/// The accounts of the build's last `MoreAccounts` round.
pub fn extra_accounts(build: &StatedBuild<'_>) -> Vec<Address> {
    build.extra_accounts.iter().map(|address| Address(*address)).collect()
}

/// The build's instructions, with each reference expanded to the builder call's accounts, the vault,
/// and the implementation's addresses.
pub fn instructions(
    build: &StatedBuild<'_>,
    recipe: &Recipe<'_>,
    chain: &ViewChain<'_>,
    vault: &Address,
) -> Result<Vec<BuiltInstruction>, Stop> {
    let extra = extra_accounts(build);
    let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;
    let called = call.accounts().map(|account| account.map(|account| *account.address));
    let called = called.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadIntent)?;
    let addresses = recipe.implementation().addresses().map_err(|_| Refusal::BadIntent)?;
    let references: Vec<Address> = called.into_iter().chain([*vault]).chain(addresses.iter().copied()).collect();
    let section = expand_section(build.section, &references).map_err(|_| Refusal::BadBuild)?;

    read_section(&section)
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

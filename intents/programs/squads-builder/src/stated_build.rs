//! The build of a stated intent whose recipe is a program: the planner simulates the intent's builder
//! and passes its result as `{builder.intent}` (`sdp_intents_spec::builder::StatedBuild`). The
//! registry checks the build against the intent's builder, with the vault as the stated payer, so this
//! builder uses it as it is. The build names each address of its instructions by a reference into
//! that call (`sdp_intents_spec::builder::CompactSection`).

use alloc::vec::Vec;

use sdp_intents_builder::stated::expand_section;
use sdp_intents_engine::Recipe;
use sdp_intents_spec::builder::{ReadyInstruction, ReadyInstructions, StatedBuild};
use sdp_intents_spec::{Address, SpecError};

use crate::compile::BuiltInstruction;
use crate::refusal::{Refusal, Stop};

/// The accounts of the build's last `MoreAccounts` round.
pub fn extra_accounts(build: &StatedBuild<'_>) -> Vec<Address> {
    build.extra_accounts.iter().map(|address| Address(*address)).collect()
}

/// The build's instructions, with each reference expanded to the builder call's accounts, the vault,
/// and the implementation's addresses.
pub fn instructions(
    build: &StatedBuild<'_>,
    recipe: &Recipe<'_>,
    called: &[Address],
    vault: &Address,
) -> Result<Vec<BuiltInstruction>, Stop> {
    let addresses = recipe.implementation().addresses().map_err(|_| Refusal::BadIntent)?;
    let references: Vec<Address> = called.iter().chain([vault]).chain(addresses.iter()).copied().collect();
    let section = expand_section(build.section, &references).map_err(|_| Refusal::BadBuild)?;

    read_section(&section)
}

/// The instructions of a section: each header, its account metas, and its data.
fn read_section(section: &[u8]) -> Result<Vec<BuiltInstruction>, Stop> {
    let read = |instruction: Result<ReadyInstruction<'_>, SpecError>| {
        let instruction = instruction.map_err(|_| Refusal::BadBuild)?;
        let accounts = instruction
            .accounts
            .iter()
            .map(|meta| meta.role().map(|role| (meta.address, role)).map_err(|_| Refusal::BadBuild))
            .collect::<Result<Vec<_>, Refusal>>()?;

        Ok(BuiltInstruction { program: *instruction.program, accounts, data: instruction.data.to_vec() })
    };

    Ok(ReadyInstructions::until_end(section).map(read).collect::<Result<_, Refusal>>()?)
}

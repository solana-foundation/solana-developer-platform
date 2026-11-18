//! The build of a stated intent whose recipe is a program: the planner simulates the intent's builder
//! and passes its result as `{builder.intent}` (`sdp_intents_spec::builder::StatedBuild`). A builder
//! under CPI returns only a hash, so this builder calls the intent's builder with the vault as the
//! rent payer, and accepts the planner's instructions and outputs only when they are the ones that
//! it returns. The build names each address of its instructions by a reference into that call
//! (`sdp_intents_spec::builder::CompactSection`), and the section expands before the hash.

use alloc::vec::Vec;

use pinocchio::account::AccountView;
use pinocchio::cpi::{get_return_data, invoke_with_slice};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use sdp_intents_engine::Recipe;
use sdp_intents_spec::builder::{CompactAddress, CompactSection, HashedReady, StatedBuild};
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

/// Calls the intent's builder by CPI, and returns the planner's instructions once their hash and the
/// outputs are the builder's.
pub fn checked(
    build: &StatedBuild<'_>,
    recipe: &Recipe<'_>,
    chain: &ViewChain<'_>,
    vault: &AccountView,
) -> Result<Vec<BuiltInstruction>, Stop> {
    let extra = extra_accounts(build);
    let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;
    let called = call.accounts().map(|account| account.map(|account| *account.address));
    let called = called.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadIntent)?;
    let addresses = recipe.implementation().addresses().map_err(|_| Refusal::BadIntent)?;
    let references: Vec<Address> =
        called.into_iter().chain([Address(vault.address().to_bytes())]).chain(addresses.iter().copied()).collect();
    let section = expand(build.section, &references)?;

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
        true => Ok(read_section(&section)?),
        false => Err(Refusal::BadBuild.into()),
    }
}

/// The compact section in the layout of the builder's instruction section, as the builder hashes it
/// in hashed mode.
fn expand(compact: &[u8], references: &[Address]) -> Result<Vec<u8>, Refusal> {
    let address = |compact: CompactAddress<'_>| match compact {
        CompactAddress::Reference(index) => references.get(usize::from(index)).map(|address| address.0),
        CompactAddress::Inline(address) => Some(*address),
    };

    CompactSection(compact).try_fold(Vec::new(), |mut section, instruction| {
        let instruction = instruction.map_err(|_| Refusal::BadBuild)?;
        let data_len = u16::try_from(instruction.data.len()).map_err(|_| Refusal::BadBuild)?;
        section.extend_from_slice(&address(instruction.program).ok_or(Refusal::BadBuild)?);
        section.push(instruction.num_accounts);
        section.extend_from_slice(&data_len.to_le_bytes());

        for account in instruction.accounts() {
            let (account, role) = account.map_err(|_| Refusal::BadBuild)?;
            section.extend_from_slice(&address(account).ok_or(Refusal::BadBuild)?);
            section.push(role);
        }

        section.extend_from_slice(instruction.data);

        Ok(section)
    })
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

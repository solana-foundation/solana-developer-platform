//! The instructions of the intent that the signer states. The builder reads the intent's interface
//! and implementation from the registry's version accounts, resolves its accounts over
//! `MoreAccounts` rounds, and builds its instructions with the engine. A static recipe builds here,
//! and a program recipe's build comes from the planner (`stated_build.rs`).

use alloc::vec::Vec;

use sdp_intents_engine::{Payers, Recipe, Resolution};
use sdp_intents_spec::{Address, RecipeKind};

use crate::compile::BuiltInstruction;
use crate::refusal::{Refusal, Stop};
use crate::stated_build::{checked, extra_accounts};
use crate::view_chain::ViewChain;
use sdp_intents_lighthouse::{GuardCall, HeldGuardInputs, Meta};
use sdp_intents_spec::builder::StatedBuild;

/// What a resolve of the stated intent found: its instructions, or the accounts of the next round.
pub enum Resolved {
    Built(Vec<BuiltInstruction>),
    MoreAccounts(Vec<Address>),
}

/// Builds the stated intent with `vault` as both payers, from the planner's build of it
/// (`sdp_intents_spec::builder::StatedBuild`). A stated flow builds each step (`flow.rs`).
pub fn build_stated(
    chain: &ViewChain<'_>,
    documents: [&[u8]; 2],
    intent: &[u8],
    vault: &Address,
    stated_build: &[u8],
) -> Result<Resolved, Stop> {
    let [_, implementation] = documents;
    let kind = sdp_intents_spec::Implementation::parse(implementation).and_then(|parsed| parsed.recipe());

    match kind.map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Flow => crate::flow::build_flow(chain, documents, intent, vault, stated_build),
        _ => {
            build_one(chain, documents, intent, vault, &StatedBuild::read(stated_build).map_err(|_| Refusal::BadBuild)?)
        }
    }
}

/// Builds one stated intent, or a step of a stated flow. A static recipe builds here, and its build
/// holds only its outputs.
pub fn build_one(
    chain: &ViewChain<'_>,
    documents: [&[u8]; 2],
    intent: &[u8],
    vault: &Address,
    build: &StatedBuild<'_>,
) -> Result<Resolved, Stop> {
    let [interface, implementation] = documents;
    let payers = Payers { fee: vault, rent: vault };
    let mut recipe =
        Recipe::parse_published(interface, implementation, intent, payers).map_err(|_| Refusal::BadIntent)?;

    if let Resolution::Missing(missing) = recipe.resolve(chain).map_err(|_| Refusal::BadIntent)? {
        return Ok(Resolved::MoreAccounts(missing.addresses().copied().collect()));
    }

    let inner = match recipe.implementation().recipe().map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Static => {
            let only_outputs = build.section.is_empty() && build.bumps.is_empty() && build.extra_accounts.is_empty();
            let outputs = static_outputs(&recipe)?;

            if !only_outputs || outputs != build.outputs {
                return Err(Refusal::BadBuild.into());
            }

            Inner { instructions: static_instructions(&recipe, chain)?, outputs }
        }
        RecipeKind::Program => {
            recipe.state_builder_bumps(build.bumps).map_err(|_| Refusal::BadBuild)?;

            let extra = extra_accounts(build);
            let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;
            let named = call.accounts().map(|account| account.map(|account| *account.address));
            let named = named.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadIntent)?;
            let needed: Vec<Address> = named
                .iter()
                .chain([call.program, vault])
                .filter(|address| chain.view(address).is_none())
                .fold(Vec::new(), |mut needed, address| {
                    if !needed.contains(address) {
                        needed.push(*address);
                    }

                    needed
                });

            if !needed.is_empty() {
                return Ok(Resolved::MoreAccounts(needed));
            }

            let vault_view = chain.view(vault).ok_or(Refusal::BadIntent)?;

            checked(build, &recipe, chain, vault_view)?
        }
        _ => return Err(Refusal::NotBuildable.into()),
    };

    Ok(Resolved::Built(held(&recipe, intent, inner)?))
}

/// A stated intent's instructions and its outputs, in borsh.
pub struct Inner {
    pub instructions: Vec<BuiltInstruction>,
    pub outputs: Vec<u8>,
}

/// The instructions between the registry's held guards when the intent asks for assertions, so the
/// stored transaction checks the intent's postconditions whoever executes it.
fn held(recipe: &Recipe<'_>, intent: &[u8], inner: Inner) -> Result<Vec<BuiltInstruction>, Refusal> {
    if !recipe.intent().options().map_err(|_| Refusal::BadIntent)?.assertions {
        return Ok(inner.instructions);
    }

    let named = inner.instructions.iter().flat_map(|instruction| instruction.accounts.iter());
    let named = named.map(|(address, role)| Meta { address: *address, role: *role });
    let calls =
        HeldGuardInputs { recipe, intent, outputs: &inner.outputs }.calls(named).map_err(|_| Refusal::BadIntent)?;
    let instruction = |call: GuardCall| {
        let accounts = call.accounts.iter().map(|meta| (meta.address, meta.role)).collect();

        BuiltInstruction { program: call.program, accounts, data: call.data }
    };

    Ok([instruction(calls.remember)].into_iter().chain(inner.instructions).chain([instruction(calls.check)]).collect())
}

/// A static recipe binds each output to an account, and an address in borsh is its 32 bytes.
fn static_outputs(recipe: &Recipe<'_>) -> Result<Vec<u8>, Refusal> {
    let count = recipe.interface().outputs().map_err(|_| Refusal::BadIntent)?.len();
    let outputs = (0u8..).take(count).map(|output| recipe.output_address(output).map(|address| address.0));

    outputs.collect::<Result<Vec<_>, _>>().map(|outputs| outputs.concat()).map_err(|_| Refusal::BadIntent)
}

fn static_instructions(recipe: &Recipe<'_>, chain: &ViewChain<'_>) -> Result<Vec<BuiltInstruction>, Refusal> {
    let built = recipe.instructions(chain).map_err(|_| Refusal::BadIntent)?;

    built
        .map(|instruction| {
            let instruction = instruction.map_err(|_| Refusal::BadIntent)?;
            let accounts = instruction
                .accounts()
                .map(|account| account.map(|account| (*account.address, account.role)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| Refusal::BadIntent)?;
            let data = instruction.data().try_fold(Vec::new(), |mut data, segment| {
                data.extend_from_slice(segment.map_err(|_| Refusal::BadIntent)?.as_slice());

                Ok::<Vec<u8>, Refusal>(data)
            })?;

            Ok(BuiltInstruction { program: *instruction.program, accounts, data })
        })
        .collect()
}

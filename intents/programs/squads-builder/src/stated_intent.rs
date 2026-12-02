//! The instructions of the intent that the signer states. The builder reads the intent's interface
//! and implementation from the registry's version accounts, resolves its accounts over
//! `MoreAccounts` rounds, and builds its instructions with the engine. A static recipe builds here,
//! and a program recipe's build comes from the planner (`stated_build.rs`). The registry checks the
//! planner's build, the outputs of a static recipe included.
//!
//! Each intent becomes a [`CheckedSegment`]: its instructions and what the stored check that runs
//! before them needs (`compile.rs`).

use alloc::boxed::Box;
use alloc::vec::Vec;

use sdp_intents_engine::{index_address, Payers, Recipe, Resolution};
use sdp_intents_lighthouse::{guarded_addresses, Meta};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, RecipeKind};

use crate::compile::{BuiltInstruction, CheckedSegment};
use crate::refusal::{Refusal, Stop};
use crate::stated_build::{extra_accounts, instructions};
use crate::view_chain::ViewChain;
use sdp_intents_spec::builder::StatedBuild;

/// What a resolve of the stated intent found: its segments, or the accounts of the next round.
pub enum Resolved {
    Built(Vec<CheckedSegment>),
    MoreAccounts(Vec<Address>),
}

/// The documents of one intent, and the registry's version accounts that hold them.
#[derive(Clone, Copy)]
pub struct Versions<'d> {
    pub documents: [&'d [u8]; 2],
    pub addresses: [Address; 2],
}

/// Builds the stated intent with `vault` as both payers, from the planner's build of it
/// (`sdp_intents_spec::builder::StatedBuild`). A stated flow builds each step (`flow.rs`).
pub fn build_stated(
    chain: &ViewChain<'_>,
    versions: Versions<'_>,
    intent: &[u8],
    vault: &Address,
    stated_build: &[u8],
) -> Result<Resolved, Stop> {
    let [_, implementation] = versions.documents;
    let kind = sdp_intents_spec::Implementation::parse(implementation).and_then(|parsed| parsed.recipe());

    match kind.map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Flow => crate::flow::build_flow(chain, versions.documents, intent, vault, stated_build),
        RecipeKind::Static
        | RecipeKind::Program
        | RecipeKind::Remote
        | RecipeKind::RemoteTransaction
        | RecipeKind::Shielded
        | RecipeKind::Read
        | RecipeKind::RemoteOutputs => {
            let build = StatedBuild::read(stated_build).map_err(|_| Refusal::BadBuild)?;

            Ok(match build_one(chain, versions, intent, vault, &build)? {
                Built::Segment(segment) => Resolved::Built(alloc::vec![*segment]),
                Built::MoreAccounts(addresses) => Resolved::MoreAccounts(addresses),
            })
        }
    }
}

/// One intent's segment, or the accounts of the next round.
pub enum Built<T = CheckedSegment> {
    Segment(Box<T>),
    MoreAccounts(Vec<Address>),
}

/// Builds one stated intent, or a step of a stated flow. A static recipe builds here. Each check
/// builds the intent again when the transaction runs, so the builder refuses a build that is not
/// stable (`sdp_intents_spec::Implementation::stable_build`).
pub fn build_one(
    chain: &ViewChain<'_>,
    versions: Versions<'_>,
    intent: &[u8],
    vault: &Address,
    build: &StatedBuild<'_>,
) -> Result<Built, Stop> {
    let [interface, implementation] = versions.documents;
    let payers = Payers { fee: vault, rent: vault };
    let mut recipe =
        Recipe::parse_published(interface, implementation, intent, payers).map_err(|_| Refusal::BadIntent)?;

    if !recipe.implementation().stable_build().map_err(|_| Refusal::BadIntent)? {
        return Err(Refusal::UnstableBuild.into());
    }

    if let Resolution::Missing(missing) = recipe.resolve(chain).map_err(|_| Refusal::BadIntent)? {
        return Ok(Built::MoreAccounts(missing.addresses().copied().collect()));
    }

    let parts = match recipe.implementation().recipe().map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Static => static_parts(&recipe, chain)?,
        RecipeKind::Program => match program_parts(&mut recipe, chain, build, vault)? {
            Built::Segment(parts) => parts,
            Built::MoreAccounts(addresses) => return Ok(Built::MoreAccounts(addresses)),
        },
        RecipeKind::Remote
        | RecipeKind::RemoteTransaction
        | RecipeKind::Shielded
        | RecipeKind::Flow
        | RecipeKind::Read
        | RecipeKind::RemoteOutputs => return Err(Refusal::NotBuildable.into()),
    };

    Ok(Built::Segment(parts.segment(&recipe, intent, versions.addresses, vault)?))
}

// The recipe nearly fills a 4 KB frame, so each kind's parts build in a frame of their own.
#[inline(never)]
fn static_parts(recipe: &Recipe<'_>, chain: &ViewChain<'_>) -> Result<Box<SegmentParts>, Refusal> {
    Ok(Box::new(SegmentParts {
        instructions: static_instructions(recipe, chain)?,
        outputs: static_outputs(recipe)?,
        builder_bumps: Vec::new(),
        chain: recipe.resolved_addresses().copied().collect(),
        builder: None,
    }))
}

#[inline(never)]
fn program_parts(
    recipe: &mut Recipe<'_>,
    chain: &ViewChain<'_>,
    build: &StatedBuild<'_>,
    vault: &Address,
) -> Result<Built<SegmentParts>, Stop> {
    recipe.state_builder_bumps(build.bumps).map_err(|_| Refusal::BadBuild)?;

    let extra = extra_accounts(build);
    let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;

    if call.program.0 == crate::ID.to_bytes() {
        return Err(Refusal::ReentersBuilder.into());
    }

    let named = call.accounts().map(|account| account.map(|account| *account.address));
    let named = named.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadIntent)?;
    // The registry calls the stated intent's builder, so the transaction must hold its accounts.
    let needed: Vec<Address> = named.iter().chain([call.program]).filter(|address| chain.view(address).is_none()).fold(
        Vec::new(),
        |mut needed, address| {
            if !needed.contains(address) {
                needed.push(*address);
            }

            needed
        },
    );

    if !needed.is_empty() {
        return Ok(Built::MoreAccounts(needed));
    }

    Ok(Built::Segment(Box::new(SegmentParts {
        instructions: instructions(build, recipe, &named, vault)?,
        outputs: build.outputs.to_vec(),
        builder_bumps: build.bumps.to_vec(),
        chain: recipe.resolved_addresses().copied().chain(extra.iter().copied()).collect(),
        builder: Some(*call.program),
    })))
}

/// What a recipe kind gives a segment.
struct SegmentParts {
    instructions: Vec<BuiltInstruction>,
    outputs: Vec<u8>,
    builder_bumps: Vec<u8>,
    chain: Vec<Address>,
    builder: Option<Address>,
}

impl SegmentParts {
    /// The segment, with the guarded accounts that `check_intent` derives when the intent keeps its
    /// assertions on.
    #[inline(never)]
    #[allow(
        clippy::boxed_local,
        reason = "unboxed, the parts overflow the caller's 4 KB frame, which holds the recipe"
    )]
    fn segment(
        self: Box<Self>,
        recipe: &Recipe<'_>,
        intent: &[u8],
        versions: [Address; 2],
        vault: &Address,
    ) -> Result<Box<CheckedSegment>, Refusal> {
        let named = self.instructions.iter().flat_map(|instruction| &instruction.accounts);
        let options = recipe.intent().options().map_err(|_| Refusal::BadIntent)?;
        let guarded = match options.assertions {
            true => guarded_addresses(named.map(|(address, role)| Meta { address: *address, role: *role }), vault),
            false => Vec::new(),
        };
        let index = |kind, id| index_address(kind, id).ok_or(Refusal::BadIntent);
        let ids = recipe.intent();
        let [interface_version, implementation_version] = versions;

        Ok(Box::new(CheckedSegment {
            intent: intent.to_vec(),
            outputs: self.outputs,
            bumps: recipe.bumps().map_err(|_| Refusal::BadIntent)?.as_slice().to_vec(),
            builder_bumps: self.builder_bumps,
            indexes_and_versions: [
                index(DocumentKind::Interface, ids.interface())?,
                index(DocumentKind::Implementation, ids.implementation())?,
                interface_version,
                implementation_version,
            ],
            chain: self.chain,
            guarded,
            builder: self.builder,
            instructions: self.instructions,
        }))
    }
}

/// The output addresses that a static implementation binds, in borsh, as the registry derives them.
fn static_outputs(recipe: &Recipe<'_>) -> Result<Vec<u8>, Refusal> {
    let count = recipe.interface().outputs().map_err(|_| Refusal::BadIntent)?.len();

    (0u8..)
        .take(count)
        .map(|output| recipe.output_address(output).map(|address| address.0).map_err(|_| Refusal::BadIntent))
        .collect::<Result<Vec<_>, _>>()
        .map(|addresses| addresses.concat())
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

//! A stated flow: a static flow whose steps all fit one Squads message (`DESIGN.md`, 4.19). The
//! planner's build holds each step's intent, whole or derived from the flow, and its build. Each
//! step must be the flow's step at its position, with the inputs that the flow binds and the flow's
//! options, so the steps are the flow that the signer states. A step that waits for a condition
//! cannot run in the same transaction as the steps before it, so the builder refuses such a flow.

use alloc::vec::Vec;

use sdp_intents_spec::builder::StatedSteps;
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::wire::NO_CONDITION;
use sdp_intents_spec::{check_step_binding, Address, Implementation, Intent, StepBinding};

use sdp_intents_render::stated_step_intent;

use crate::refusal::{Refusal, Stop};
use crate::stated_intent::{build_one, Resolved};
use crate::view_chain::ViewChain;

pub fn build_flow(
    chain: &ViewChain<'_>,
    documents: [&[u8]; 2],
    intent: &[u8],
    vault: &Address,
    stated_build: &[u8],
) -> Result<Resolved, Stop> {
    let [_, implementation] = documents;
    let flow = Implementation::parse(implementation).map_err(|_| Refusal::BadIntent)?;
    let flow_intent = Intent::parse(intent).map_err(|_| Refusal::BadIntent)?;
    let named = flow.steps().map_err(|_| Refusal::BadIntent)?;
    let steps = StatedSteps::read(stated_build).map_err(|_| Refusal::BadBuild)?;
    let steps = steps.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadBuild)?;

    if steps.len() != named.len() || named.iter().any(|step| step.ready != NO_CONDITION) {
        return Err(Refusal::NotBuildable.into());
    }

    let options = flow_intent.options().map_err(|_| Refusal::BadIntent)?;
    let intents = steps.iter().zip(0u8..).map(|(step, position)| {
        stated_step_intent(implementation, intent, position, step.intent).map_err(|_| Refusal::BadIntent)
    });
    let intents = intents.collect::<Result<Vec<_>, _>>()?;
    let versions = intents.iter().zip(0u8..).map(|(step_intent, position)| {
        let step_intent = Intent::parse(step_intent).map_err(|_| Refusal::BadIntent)?;
        let binding = StepBinding {
            flow,
            flow_intent,
            step: position,
            recovery: false,
            fee_payer: vault,
            rent_payer: vault,
            blanked: 0,
        };
        let bound = check_step_binding(&binding, &step_intent).is_ok()
            && step_intent.options().map_err(|_| Refusal::BadIntent)? == options;

        match bound {
            true => step_versions(&step_intent),
            false => Err(Refusal::BadIntent),
        }
    });
    let versions = versions.collect::<Result<Vec<_>, _>>()?;

    let missing: Vec<Address> =
        versions.iter().flatten().filter(|address| chain.view(address).is_none()).copied().collect();

    if !missing.is_empty() {
        return Ok(Resolved::MoreAccounts(missing));
    }

    let mut instructions = Vec::new();
    let mut more = Vec::new();

    for ((step, step_intent), [interface, implementation]) in steps.iter().zip(&intents).zip(&versions) {
        let version = |address: &Address| chain.version(&pinocchio::address::Address::new_from_array(address.0));
        let documents = [version(interface)?, version(implementation)?];

        match build_one(chain, documents, step_intent, vault, &step.build)? {
            Resolved::Built(built) => instructions.extend(built),
            Resolved::MoreAccounts(addresses) => {
                for address in addresses {
                    if !more.contains(&address) {
                        more.push(address);
                    }
                }
            }
        }
    }

    match more.is_empty() {
        true => Ok(Resolved::Built(instructions)),
        false => Ok(Resolved::MoreAccounts(more)),
    }
}

/// The version accounts of the step's interface and implementation.
fn step_versions(intent: &Intent<'_>) -> Result<[Address; 2], Refusal> {
    let version = |kind, id| sdp_intents_engine::version_address(kind, id).ok_or(Refusal::BadIntent);

    Ok([
        version(DocumentKind::Interface, intent.interface())?,
        version(DocumentKind::Implementation, intent.implementation())?,
    ])
}

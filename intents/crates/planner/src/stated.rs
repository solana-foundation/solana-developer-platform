//! The message of an intent's stated intent input, from the documents in the registry's version
//! accounts, the outputs of its build, and the mints that its amounts name. A stated flow's message
//! holds each step's. `verify_intent` checks that each implementation is approved
//! (`programs/registry/src/verify/nested.rs`).

use sdp_intents_engine::{Chain, Payers, Recipe};
use sdp_intents_render::{stated_flow_message, stated_intent_message, stated_step_intent, Name, StatedIntent, Values};
use sdp_intents_spec::builder::{StatedBuild, StatedSteps};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Intent, RecipeKind, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::registry::version_address;
use crate::PlanError;

/// The accounts that the message still needs, or the message, which is `None` when the intent
/// states no intent.
pub(crate) enum StatedMessage {
    Missing(Vec<Address>),
    Rendered(Option<String>),
}

/// `stated_build` is the build that the recipe's builder takes, as a borsh `Vec<u8>`, or `None`
/// when the recipe takes none. `names` are the outer message's.
pub(crate) fn stated_message<C: Chain>(
    recipe: &Recipe<'_>,
    stated_build: Option<&[u8]>,
    chain: &C,
    names: &[Name],
) -> Result<StatedMessage, PlanError> {
    let Some(stated) = recipe.stated_intent()? else { return Ok(StatedMessage::Rendered(None)) };
    let versions = [stated.versions.interface, stated.versions.implementation];
    let build = stated_build.map(|build| build.get(4..).ok_or(PlanError::StatedRecipe)).transpose()?;

    let own_documents = match documents(chain, &versions)? {
        Documents::Missing(missing) => return Ok(StatedMessage::Missing(missing)),
        Documents::Read(documents) => documents,
    };
    let [interface, implementation] = own_documents.as_slice() else { return Err(PlanError::StatedRecipe) };
    let [interface, implementation] = [*interface, *implementation];
    let flow = sdp_intents_spec::Implementation::parse(implementation)?.recipe()? == RecipeKind::Flow;

    let steps = match (flow, build) {
        (true, Some(build)) => StatedSteps::read(build)?.collect::<Result<Vec<_>, _>>()?,
        (true, None) => return Err(PlanError::StatedRecipe),
        (false, _) => Vec::new(),
    };
    let step_intents = steps
        .iter()
        .zip(0u8..)
        .map(|(step, position)| stated_step_intent(implementation, stated.document, position, step.intent))
        .collect::<Result<Vec<_>, _>>()?;
    let step_versions = step_intents.iter().map(|intent| intent_versions(intent)).collect::<Result<Vec<_>, _>>()?;
    let step_documents = match documents(chain, &step_versions.concat())? {
        Documents::Missing(missing) => return Ok(StatedMessage::Missing(missing)),
        Documents::Read(documents) => documents,
    };

    let outputs = match (flow, build) {
        (false, Some(build)) => StatedBuild::read(build)?.outputs,
        _ => &[],
    };
    let own = StatedIntent { interface, implementation, intent: stated.document, outputs };
    let stated_steps: Vec<StatedIntent<'_>> = step_documents
        .chunks(2)
        .zip(steps.iter().zip(&step_intents))
        .map(|(documents, (step, intent))| match documents {
            [interface, implementation] => {
                Ok(StatedIntent { interface, implementation, intent, outputs: step.build.outputs })
            }
            _ => Err(PlanError::StatedRecipe),
        })
        .collect::<Result<_, _>>()?;

    let mints = core::iter::once(&own).chain(&stated_steps).map(|intent| input_mints(intent, chain));
    let mints: Vec<Address> = mints.collect::<Result<Vec<_>, _>>()?.concat();

    if !mints.is_empty() {
        return Ok(StatedMessage::Missing(mints));
    }

    let message = match flow {
        true => stated_flow_message(&own, &stated_steps, chain, names)?,
        false => stated_intent_message(&own, chain, names)?,
    };

    Ok(StatedMessage::Rendered(Some(message)))
}

/// The version accounts of the interface and the implementation that an intent names.
fn intent_versions(intent: &[u8]) -> Result<[Address; 2], PlanError> {
    let intent = Intent::parse(intent)?;

    Ok([
        version_address(DocumentKind::Interface, intent.interface())?,
        version_address(DocumentKind::Implementation, intent.implementation())?,
    ])
}

enum Documents<'c> {
    Missing(Vec<Address>),
    Read(Vec<&'c [u8]>),
}

/// The document in each version account, in order.
fn documents<'c, C: Chain>(chain: &'c C, versions: &[Address]) -> Result<Documents<'c>, PlanError> {
    let missing: Vec<Address> = versions.iter().filter(|address| chain.account(address).is_none()).copied().collect();

    if !missing.is_empty() {
        return Ok(Documents::Missing(missing));
    }

    let document = |address: &Address| {
        let account = chain.account(address).ok_or(PlanError::Unresolved)?;

        match *account.owner == REGISTRY_PROGRAM {
            true => account.data.get(VERSION_HEADER_LEN..).ok_or(PlanError::NotAVersion(*address)),
            false => Err(PlanError::NotAVersion(*address)),
        }
    };

    versions.iter().map(document).collect::<Result<_, _>>().map(Documents::Read)
}

/// The mints that the intent's amounts name and the chain does not hold yet.
fn input_mints<C: Chain>(intent: &StatedIntent<'_>, chain: &C) -> Result<Vec<Address>, PlanError> {
    let nobody = Address::default();
    let payers = Payers { fee: &nobody, rent: &nobody };
    let recipe = Recipe::parse_published(intent.interface, intent.implementation, intent.intent, payers)?;
    let values = Values { recipe: &recipe, chain, outputs: &[], intents: &[], stated_intent: None, names: &[] };

    Ok(values.input_mints()?.into_iter().filter(|mint| chain.account(mint).is_none()).collect())
}

//! The message of an intent's stated intent input, from the documents in the registry's version
//! accounts and the mints that its amounts name. `verify_intent` checks that its implementation is
//! approved (`programs/registry/src/verify/nested.rs`).

use sdp_intents_engine::{Chain, Payers, Recipe};
use sdp_intents_render::{stated_intent_message, Values};
use sdp_intents_spec::{Address, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::PlanError;

/// The accounts that the message still needs, or the message, which is `None` when the intent
/// states no intent.
pub(crate) enum StatedMessage {
    Missing(Vec<Address>),
    Rendered(Option<String>),
}

pub(crate) fn stated_message<C: Chain>(recipe: &Recipe<'_>, chain: &C) -> Result<StatedMessage, PlanError> {
    let Some(stated) = recipe.stated_intent()? else { return Ok(StatedMessage::Rendered(None)) };
    let versions = [stated.versions.interface, stated.versions.implementation];
    let missing: Vec<Address> = versions.iter().filter(|address| chain.account(address).is_none()).copied().collect();

    if !missing.is_empty() {
        return Ok(StatedMessage::Missing(missing));
    }

    let document = |address: &Address| {
        let account = chain.account(address).ok_or(PlanError::Unresolved)?;

        match *account.owner == REGISTRY_PROGRAM {
            true => account.data.get(VERSION_HEADER_LEN..).ok_or(PlanError::NotAVersion(*address)),
            false => Err(PlanError::NotAVersion(*address)),
        }
    };
    let [interface, implementation] =
        [document(&stated.versions.interface)?, document(&stated.versions.implementation)?];

    let nobody = Address::default();
    let inner =
        Recipe::parse_published(interface, implementation, stated.document, Payers { fee: &nobody, rent: &nobody })?;
    let values = Values { recipe: &inner, chain, outputs: &[], intents: &[], stated_intent: None };
    let mints: Vec<Address> = values.input_mints()?.into_iter().filter(|mint| chain.account(mint).is_none()).collect();

    if !mints.is_empty() {
        return Ok(StatedMessage::Missing(mints));
    }

    Ok(StatedMessage::Rendered(Some(stated_intent_message(interface, implementation, stated.document, chain)?)))
}

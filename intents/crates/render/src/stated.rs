//! The message of a stated intent input, such as a multisig proposal's transaction. The intent did
//! not run, so a template that names an account or a payer does not render. Its outputs come from
//! its build, which the recipe's builder checks against the stated intent's own builder
//! (`sdp_intents_spec::builder::StatedBuild`).

use alloc::string::String;
use alloc::vec::Vec;

use sdp_intents_engine::{Chain, Recipe};
use sdp_intents_spec::Address;

use crate::{Column, NestedText, RenderError, Values};

/// A stated intent, or a step of a stated flow: its documents, its intent, and its build's outputs.
#[derive(Clone, Copy)]
pub struct StatedIntent<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
}

/// The implementation's message, then the guarantees that the stored transaction holds when the
/// intent asks for assertions.
pub fn stated_intent_message<C: Chain>(stated: &StatedIntent<'_>, chain: &C) -> Result<String, RenderError> {
    stated_intent_text(stated, chain).map(|text| text.text())
}

fn stated_intent_text<C: Chain>(stated: &StatedIntent<'_>, chain: &C) -> Result<NestedText, RenderError> {
    let nobody = Address::default();
    let payers = sdp_intents_engine::Payers { fee: &nobody, rent: &nobody };
    let recipe = Recipe::parse_published(stated.interface, stated.implementation, stated.intent, payers)?;

    if recipe.stated_intent()?.is_some() {
        return Err(RenderError::BadTemplate);
    }

    let values = Values { recipe: &recipe, chain, outputs: stated.outputs, intents: &[], stated_intent: None };
    let outcome = render(&values, recipe.implementation().message()?)?;

    if !recipe.intent().options()?.assertions {
        return Ok(NestedText { outcome, guarantees: Vec::new() });
    }

    let interface = recipe.interface();
    let implementation = recipe.implementation();
    let interface_messages = interface.post_conditions()?.iter().map(|condition| interface.text(condition.message));
    let implementation_messages =
        implementation.post_conditions()?.iter().map(|condition| implementation.text(condition.message));
    let guarantees = interface_messages
        .chain(implementation_messages)
        .map(|template| render(&values, template?))
        .collect::<Result<Vec<_>, RenderError>>()?;

    Ok(NestedText { outcome, guarantees })
}

/// The flow's outcome, then each step's, as [`crate::flow_text`] writes them. One transaction holds
/// every step.
pub fn stated_flow_message<C: Chain>(
    flow: &StatedIntent<'_>,
    steps: &[StatedIntent<'_>],
    chain: &C,
) -> Result<String, RenderError> {
    let outcome = flow_outcome(flow, chain)?;
    let steps = steps.iter().map(|step| stated_intent_text(step, chain)).collect::<Result<Vec<_>, _>>()?;

    Ok(crate::flow_text(&outcome, &steps))
}

/// A recipe fills most of a 4 KB onchain stack frame, so each function that holds one holds nothing
/// else that is large.
fn flow_outcome<C: Chain>(flow: &StatedIntent<'_>, chain: &C) -> Result<String, RenderError> {
    let nobody = Address::default();
    let payers = sdp_intents_engine::Payers { fee: &nobody, rent: &nobody };
    let recipe = Recipe::parse_published(flow.interface, flow.implementation, flow.intent, payers)?;
    let values = Values { recipe: &recipe, chain, outputs: &[], intents: &[], stated_intent: None };

    render(&values, recipe.implementation().message()?)
}

fn render<C: Chain>(values: &Values<'_, '_, C>, template: &[u8]) -> Result<String, RenderError> {
    match template.windows(2).any(|pair| matches!(pair, [b'{', b'a' | b'p'])) {
        true => Err(RenderError::BadTemplate),
        false => values.render(template, Column::Message),
    }
}

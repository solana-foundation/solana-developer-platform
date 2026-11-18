//! The message of a stated intent input, such as a multisig proposal's transaction. The intent did
//! not run, so a template that names an account or a payer does not render. Its outputs come from
//! its build, which the recipe's builder checks against the stated intent's own builder
//! (`sdp_intents_spec::builder::StatedBuild`).

use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

use sdp_intents_engine::{Chain, Recipe};
use sdp_intents_spec::builder::StepIntent;
use sdp_intents_spec::{Address, DerivedStepIntent, Implementation, Intent};

use crate::{Column, Name, RenderError, Values};

/// A stated intent, or a step of a stated flow: its documents, its intent, and its build's outputs.
#[derive(Clone, Copy)]
pub struct StatedIntent<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
}

/// The implementation's message, with the outer message's `names`. Nothing checks the intent's
/// postconditions when the stored transaction runs, so the message states no guarantee.
pub fn stated_intent_message<C: Chain>(
    stated: &StatedIntent<'_>,
    chain: &C,
    names: &[Name],
) -> Result<String, RenderError> {
    let nobody = Address::default();
    let payers = sdp_intents_engine::Payers { fee: &nobody, rent: &nobody };
    let recipe = Recipe::parse_published(stated.interface, stated.implementation, stated.intent, payers)?;

    if recipe.stated_intent()?.is_some() {
        return Err(RenderError::BadTemplate);
    }

    let values = Values { recipe: &recipe, chain, outputs: stated.outputs, intents: &[], stated_intent: None, names };

    render(&values, recipe.implementation().message()?)
}

/// The flow's outcome, then each step's, as [`crate::flow_text`] writes them. One transaction holds
/// every step.
pub fn stated_flow_message<C: Chain>(
    flow: &StatedIntent<'_>,
    steps: &[StatedIntent<'_>],
    chain: &C,
    names: &[Name],
) -> Result<String, RenderError> {
    let outcome = flow_outcome(flow, chain, names)?;
    let steps = steps.iter().map(|step| stated_intent_message(step, chain, names)).collect::<Result<Vec<_>, _>>()?;

    Ok(crate::flow_text(&outcome, &steps))
}

/// A recipe fills most of a 4 KB onchain stack frame, so each function that holds one holds nothing
/// else that is large.
fn flow_outcome<C: Chain>(flow: &StatedIntent<'_>, chain: &C, names: &[Name]) -> Result<String, RenderError> {
    let nobody = Address::default();
    let payers = sdp_intents_engine::Payers { fee: &nobody, rent: &nobody };
    let recipe = Recipe::parse_published(flow.interface, flow.implementation, flow.intent, payers)?;
    let values = Values { recipe: &recipe, chain, outputs: &[], intents: &[], stated_intent: None, names };

    render(&values, recipe.implementation().message()?)
}

/// The intent of the step at `position` of a stated flow, which the flow's build holds whole or
/// derives (`sdp_intents_spec::DerivedStepIntent`). `flow` is the flow's implementation document.
pub fn stated_step_intent<'s>(
    flow: &[u8],
    flow_intent: &[u8],
    position: u8,
    step: StepIntent<'s>,
) -> Result<Cow<'s, [u8]>, RenderError> {
    let versions = match step {
        StepIntent::Carried(intent) => return Ok(Cow::Borrowed(intent)),
        StepIntent::Derived(versions) => versions,
    };
    let derived = DerivedStepIntent {
        flow: Implementation::parse_published(flow)?,
        flow_intent: Intent::parse(flow_intent)?,
        step: position,
        versions,
    };
    let mut bytes = vec![0; derived.byte_len()?];
    derived.write(&mut bytes)?;

    Ok(Cow::Owned(bytes))
}

fn render<C: Chain>(values: &Values<'_, '_, C>, template: &[u8]) -> Result<String, RenderError> {
    match template.windows(2).any(|pair| matches!(pair, [b'{', b'a' | b'p'])) {
        true => Err(RenderError::BadTemplate),
        false => values.render(template, Column::Message),
    }
}

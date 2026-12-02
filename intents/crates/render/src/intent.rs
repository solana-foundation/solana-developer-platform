//! The implementation identity, outcome, and checks of one signed intent.

use alloc::borrow::ToOwned;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use sdp_intents_engine::Chain;
use sdp_intents_spec::mint::NATIVE_MINT_DECIMALS;
use sdp_intents_spec::{Implementation, IntentOptions, RecipeKind};

use crate::template::{with_decimals, Column};
use crate::values::Values;
use crate::RenderError;

/// One intent's part of a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessagePart {
    pub implementation: String,
    pub outcome: String,
    pub details: String,
}

impl MessagePart {
    /// The most that the rent payer spends, in SOL. A segment that creates no account states none.
    pub fn with_rent_cap(self, rent_cap: u64) -> Self {
        match rent_cap {
            0 => self,
            _ => Self { details: format!("{}\nRent: up to {} SOL", self.details, sol(rent_cap)), ..self },
        }
    }

    /// The canonical text that the registry checks against the owner's signature.
    pub fn text(&self) -> String {
        format!("{}\n\n{}\n\n{}", self.implementation, self.outcome, self.details)
    }
}

/// The text of a flow whose steps one stored transaction holds: `<the flow's outcome>: 1: <a>, then
/// 2: <b>`. A nested intent states its outcome only, because nothing checks its postconditions when
/// the stored transaction runs.
pub fn flow_text(outcome: &str, steps: &[String]) -> String {
    let outcomes: Vec<String> = (1usize..).zip(steps).map(|(number, step)| format!("{number}: {step}")).collect();

    format!("{outcome}: {}", outcomes.join(", then "))
}

/// Lamports as SOL, such as `0.00148844`.
pub fn sol(lamports: u64) -> String {
    with_decimals(lamports.to_string(), Some(NATIVE_MINT_DECIMALS))
}

/// Program recipes rebuild instructions. External builders permit only program and guarantee checks.
pub fn checks_text(implementation: Implementation<'_>, options: IntentOptions) -> Result<String, RenderError> {
    let url = || printable(implementation.url()?);
    let (builder, rebuilt) = match implementation.recipe()? {
        RecipeKind::Static | RecipeKind::Program => (String::new(), true),
        RecipeKind::Remote => (format!("\nBuilder: {}", url()?), false),
        RecipeKind::RemoteTransaction => (format!("\nBuilder: {} (signed transaction)", url()?), false),
        RecipeKind::Shielded => ("\nBuilder: private spend".to_owned(), false),
        RecipeKind::Flow => return Err(RenderError::FlowRecipe),
        RecipeKind::Read | RecipeKind::RemoteOutputs => {
            return Err(RenderError::Engine(sdp_intents_engine::EngineError::ReadRecipe))
        }
    };
    let instructions = if rebuilt { "instructions" } else { "programs" };
    let checked = match (options.verify_intent, options.assertions) {
        (true, true) => format!("guarantees, {instructions}"),
        (true, false) => instructions.to_owned(),
        (false, true) => "guarantees".to_owned(),
        (false, false) => "none (simulation only)".to_owned(),
    };

    Ok(format!("Checked: {checked}{builder}"))
}

/// The display name of a known network. An unknown network retains its genesis hash.
pub fn network_name(cluster: &str) -> &str {
    match cluster {
        "mainnet" => "Mainnet",
        "devnet" => "Devnet",
        "testnet" => "Testnet",
        other => other,
    }
}

/// Template values contain printable ASCII. Only the renderer can add line breaks.
pub fn printable(bytes: &[u8]) -> Result<&str, RenderError> {
    let text = core::str::from_utf8(bytes).map_err(|_| RenderError::UnsafeText)?;

    match text.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
        true => Ok(text),
        false => Err(RenderError::UnsafeText),
    }
}

impl<C: Chain> Values<'_, '_, C> {
    /// The message of each postcondition, the interface's first, in the order that verification
    /// checks them.
    pub fn guarantees(&self) -> Result<Vec<String>, RenderError> {
        let interface = self.recipe.interface();
        let implementation = self.recipe.implementation();
        let interface_messages =
            interface.post_conditions()?.iter().map(|condition| interface.post_condition_message(condition));
        let implementation_messages =
            implementation.post_conditions()?.iter().map(|condition| implementation.post_condition_message(condition));

        interface_messages
            .chain(implementation_messages)
            .map(|template| self.render(template?, Column::Message))
            .collect()
    }

    /// The organization name comes from its registry account. The implementation fixes the interface.
    pub fn message(&self, organization: &str) -> Result<MessagePart, RenderError> {
        let interface = self.recipe.interface();
        let implementation = self.recipe.implementation();
        let rendered = self.render(implementation.message()?, Column::Message)?;
        let id = implementation.id();

        let checks = checks_text(*implementation, self.recipe.intent().options()?)?;
        let settlement = if interface.settles_later() { "\nSettlement: later" } else { "" };

        Ok(MessagePart {
            implementation: format!("{organization}/{}@{}", printable(implementation.name()?)?, id.version),
            outcome: format!("{rendered}{settlement}"),
            details: checks,
        })
    }
}

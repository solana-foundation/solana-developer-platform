//! The intent's part of a message: what it does, then how it is built and checked.

use alloc::borrow::ToOwned;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use sdp_intents_engine::Chain;
use sdp_intents_spec::{Implementation, IntentOptions, RecipeKind};

use crate::template::{with_decimals, Column};
use crate::values::Values;
use crate::RenderError;

/// One intent's part of a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessagePart {
    pub outcome: String,
    pub details: String,
}

impl MessagePart {
    /// The most that the rent payer spends, in SOL. A segment that creates no account states none.
    pub fn with_rent_cap(self, rent_cap: u64) -> Self {
        match rent_cap {
            0 => self,
            _ => Self { details: format!("{} | rent up to {} SOL", self.details, sol(rent_cap)), ..self },
        }
    }

    /// `<outcome> || <details>`: the part that a program checks against a signed message.
    pub fn text(&self) -> String {
        format!("{} || {}", self.outcome, self.details)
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
    with_decimals(lamports.to_string(), Some(9))
}

/// Who built the instructions, when the registry did not, and what the chain checks, in words a
/// signer reads without knowing the system: `checked onchain: instructions and guarantees` when
/// `verify_intent` rebuilds the instructions and the assertions hold the guarantees. When a
/// builder outside the registry builds them, `verify_intent` limits them to their programs.
pub fn checks_text(implementation: Implementation<'_>, options: IntentOptions) -> Result<String, RenderError> {
    let url = || printable(implementation.url()?);
    let (built_by, rebuilt) = match implementation.recipe()? {
        RecipeKind::Static | RecipeKind::Program => (String::new(), true),
        RecipeKind::Remote => (format!("built by {}, ", url()?), false),
        RecipeKind::RemoteTransaction => (format!("built and signed by {}, ", url()?), false),
        RecipeKind::Shielded => ("a private spend, ".to_owned(), false),
        RecipeKind::Flow => return Err(RenderError::FlowRecipe),
        RecipeKind::Read | RecipeKind::RemoteOutputs => {
            return Err(RenderError::Engine(sdp_intents_engine::EngineError::ReadRecipe))
        }
    };
    let instructions = if rebuilt { "instructions" } else { "programs" };
    let checked = match (options.verify_intent, options.assertions) {
        (true, true) => format!("checked onchain: {instructions} and guarantees"),
        (true, false) => format!("checked onchain: {instructions}"),
        (false, true) => "checked onchain: guarantees".to_owned(),
        (false, false) => "not checked onchain, only simulated".to_owned(),
    };

    Ok(format!("{built_by}{checked}"))
}

/// Text that the message can hold: printable ASCII only, so that no character looks like another.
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
        let interface_messages = interface.post_conditions()?.iter().map(|condition| interface.text(condition.message));
        let implementation_messages =
            implementation.post_conditions()?.iter().map(|condition| implementation.text(condition.message));

        interface_messages
            .chain(implementation_messages)
            .map(|template| self.render(template?, Column::Message))
            .collect()
    }

    /// The intent's part of the message. The outcome is the implementation's message. The details
    /// are `<implementation id> | <who built it, and what the chain checks>`. An id is the
    /// organization, the name, and the version, such as `solana.org/spl-token-transfer@1.0.0`. The
    /// implementation names its one interface and that interface's major version, and a later
    /// minor version only tightens the guarantees, so the message leaves the interface out. The
    /// caller reads `organization`, the publisher's name, from the publisher's account.
    pub fn message(&self, organization: &str) -> Result<MessagePart, RenderError> {
        let interface = self.recipe.interface();
        let implementation = self.recipe.implementation();
        let rendered = self.render(implementation.message()?, Column::Message)?;
        let id = implementation.id();
        let version = format!("{}.{}.{}", id.version.major.get(), id.version.minor.get(), id.version.patch.get());

        let checks = checks_text(*implementation, self.recipe.intent().options()?)?;
        let settlement = if interface.settles_later() { " | settles later" } else { "" };

        Ok(MessagePart {
            outcome: format!("{rendered}{settlement}"),
            details: format!("{organization}/{}@{version} | {checks}", printable(implementation.name()?)?),
        })
    }
}

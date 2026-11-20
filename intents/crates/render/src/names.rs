//! Labels that a message prints in place of an address: an implementation's names (`DESIGN.md`, 4.5).
//! A renderer derives each address itself, so a label is true of its address.
//! The outer message's names also apply to each nested message, such as a proposal's transaction.

use alloc::string::String;
use alloc::vec::Vec;

use sdp_intents_engine::Chain;
use sdp_intents_spec::Address;

use crate::{Column, RenderError, Values};

/// An address and the label that a message prints in its place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Name {
    pub address: Address,
    pub label: String,
}

impl<C: Chain> Values<'_, '_, C> {
    /// The names of the recipe's implementation, each label rendered with the intent's inputs. The
    /// recipe must be resolved.
    pub fn own_names(&self) -> Result<Vec<Name>, RenderError> {
        let unnamed = Values { names: &[], ..*self };
        let implementation = self.recipe.implementation();

        implementation
            .names()?
            .iter()
            .map(|name| {
                let label = unnamed.render(implementation.name_label(name)?, Column::Message)?;

                Ok(Name { address: self.recipe.name_address(name)?, label })
            })
            .collect()
    }

    /// The label of `address`, when a name holds it.
    pub(crate) fn label(&self, address: &Address) -> Option<&str> {
        self.names.iter().find(|name| name.address == *address).map(|name| name.label.as_str())
    }
}

//! Labels that a message prints in place of an address: an implementation's names (`DESIGN.md`, 4.5),
//! and a bunker's vault. A renderer derives each address itself, so a label is true of its address.
//! The outer message's names also apply to each nested message, such as a proposal's transaction.

use alloc::string::String;
use alloc::vec::Vec;

use sdp_intents_engine::{find_program_address, Chain};
use sdp_intents_spec::Address;

use crate::{Column, RenderError, Values};

/// An address and the label that a message prints in its place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Name {
    pub address: Address,
    pub label: String,
}

/// `CED9qi4E1YkNpozk6bLnBiVYVNtwwJfXLqD7rN2EGTfe`, the bunker program (`programs/bunker`).
pub const BUNKER_PROGRAM: Address = Address([
    166, 210, 216, 244, 146, 20, 249, 71, 123, 221, 154, 140, 95, 17, 187, 58, 101, 231, 34, 241, 185, 80, 2, 193, 241,
    41, 19, 41, 150, 198, 225, 241,
]);
/// The seed of a bunker's vault, before the owner.
pub const BUNKER_VAULT_SEED: &[u8] = b"vault";
pub const BUNKER_VAULT_LABEL: &str = "your bunker vault";

/// The vault of `owner`'s bunker, which the text that the owner signs calls `your bunker vault`.
pub fn bunker_vault_name(owner: &Address) -> Option<Name> {
    let address = find_program_address(&[BUNKER_VAULT_SEED, &owner.0], &BUNKER_PROGRAM)?;

    Some(Name { address, label: String::from(BUNKER_VAULT_LABEL) })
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
                let label = unnamed.render(implementation.text(name.label)?, Column::Message)?;

                Ok(Name { address: self.recipe.name_address(name)?, label })
            })
            .collect()
    }

    /// The label of `address`, when a name holds it.
    pub(crate) fn label(&self, address: &Address) -> Option<&str> {
        self.names.iter().find(|name| name.address == *address).map(|name| name.label.as_str())
    }
}

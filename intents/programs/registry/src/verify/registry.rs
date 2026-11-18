//! The registry part of `verify_intent`: the indexes name the documents, and the implementation
//! version is approved unless the intent allows an unapproved one. The kinds of the indexes, and
//! the interface of the implementation index, are constraints of the accounts.
//!
//! The engine's `bind` checks that the documents are the ones that the intent names. A version
//! account that the registry owns holds the document of the id in it, because `publish` creates
//! it only at the address of that id. So no address needs to be derived here.

use anchor_lang::prelude::*;
use anchor_lang::AnchorAccount;
use sdp_intents_engine::Recipe;
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};

use crate::error::RegistryError;
use crate::state::index::{Index, IndexAccount};
use crate::state::{spec_address, stored_version};

pub fn check_indexes(
    interface_index: &IndexAccount,
    implementation_index: &IndexAccount,
    recipe: &Recipe<'_>,
) -> Result<()> {
    let interface_data = interface_index.data()?;
    let interface = Index::parse(&interface_data)?;
    let implementation_data = implementation_index.data()?;
    let implementation = Index::parse(&implementation_data)?;
    let implementation_id = recipe.implementation().id();

    require_names(&interface, recipe.interface().id())?;
    require_names(&implementation, implementation_id)?;

    if recipe.intent().options().map_err(|_| RegistryError::RecipeRefused)?.allow_unapproved {
        return Ok(());
    }

    let version_approved =
        implementation.entry(&stored_version(&implementation_id.version)).is_some_and(|entry| entry.approved.get());
    require!(version_approved && interface.approves(implementation_index.address()), RegistryError::NotApproved);

    Ok(())
}

/// `check_indexes` for indexes among the remaining accounts, which no account constraint checks.
pub fn check_passed_indexes(
    interface_index: &AccountView,
    implementation_index: &AccountView,
    recipe: &Recipe<'_>,
) -> Result<()> {
    let interface_index = IndexAccount::load(*interface_index)?;
    let implementation_index = IndexAccount::load(*implementation_index)?;

    require!(
        interface_index.kind()? == DocumentKind::Interface
            && implementation_index.kind()? == DocumentKind::Implementation,
        RegistryError::WrongIndexKind
    );
    require!(implementation_index.header()?.interface == *interface_index.address(), RegistryError::WrongAccount);

    check_indexes(&interface_index, &implementation_index, recipe)
}

fn require_names(index: &Index<'_>, id: &DocumentIdV1) -> Result<()> {
    require!(
        spec_address(&index.header.organization) == id.publisher && index.header.name_hash == id.name_hash,
        RegistryError::WrongAccount
    );

    Ok(())
}

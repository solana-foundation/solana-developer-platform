//! The registry part of `verify_intent`: the indexes name the documents, and the implementation
//! version is approved. No intent can waive the approval. The kinds of the indexes, and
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

/// The exact versions that an intent names.
#[derive(Clone, Copy)]
pub struct DocumentIds<'d> {
    pub interface: &'d DocumentIdV1,
    pub implementation: &'d DocumentIdV1,
}

impl<'d> DocumentIds<'d> {
    pub fn of(recipe: &'d Recipe<'_>) -> Self {
        Self { interface: recipe.interface().id(), implementation: recipe.implementation().id() }
    }
}

pub fn check_indexes(
    interface_index: &IndexAccount,
    implementation_index: &IndexAccount,
    ids: DocumentIds<'_>,
) -> Result<()> {
    let interface_data = interface_index.data()?;
    let interface = Index::parse(&interface_data)?;
    let implementation_data = implementation_index.data()?;
    let implementation = Index::parse(&implementation_data)?;
    let implementation_id = ids.implementation;

    require_names(&interface, ids.interface)?;
    require_names(&implementation, implementation_id)?;

    let version_approved =
        implementation.entry(&stored_version(&implementation_id.version)).is_some_and(|entry| entry.approved.get());
    require!(version_approved && interface.approves(implementation_index.address()), RegistryError::NotApproved);

    Ok(())
}

/// `check_indexes` for indexes among the remaining accounts, which no account constraint checks.
pub fn check_passed_indexes(
    interface_index: &AccountView,
    implementation_index: &AccountView,
    ids: DocumentIds<'_>,
) -> Result<()> {
    let interface_index = IndexAccount::load(*interface_index)?;
    let implementation_index = IndexAccount::load(*implementation_index)?;

    require!(
        interface_index.kind()? == DocumentKind::Interface
            && implementation_index.kind()? == DocumentKind::Implementation,
        RegistryError::WrongIndexKind
    );
    require!(implementation_index.header()?.interface == *interface_index.address(), RegistryError::WrongAccount);

    check_indexes(&interface_index, &implementation_index, ids)
}

fn require_names(index: &Index<'_>, id: &DocumentIdV1) -> Result<()> {
    require!(
        spec_address(&index.header.organization) == id.publisher && index.header.name_hash == id.name_hash,
        RegistryError::WrongAccount
    );

    Ok(())
}

use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;

/// The rent of the removed address goes to `recipient`. The implementation index is only a key in
/// the interface's list, so it stays unchecked.
#[derive(Accounts)]
pub struct UnapproveImplementation {
    #[account(
        constraint = organization.authorizes(&interface_index.header()?.approve_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = interface_index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut, constraint = interface_index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub interface_index: IndexAccount,
    pub implementation_index: UncheckedAccount,
    #[account(mut)]
    pub recipient: UncheckedAccount,
}

pub fn unapprove_implementation(ctx: &mut Context<UnapproveImplementation>) -> Result<()> {
    let accounts = &ctx.accounts;
    let mut interface_view = *accounts.interface_index.account();

    index::remove_approved(&mut interface_view, accounts.recipient.account(), accounts.implementation_index.address())
}

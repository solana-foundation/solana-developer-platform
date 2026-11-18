//! A version of an implementation is approved when the interface's list holds the implementation
//! and the version's entry is approved. Only the interface's approve authority changes either.

use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;

/// `organization` is the interface's, which resolves an approve authority of `Address::default()`.
#[derive(Accounts)]
pub struct ApproveImplementation {
    #[account(mut)]
    pub payer: Signer,
    #[account(
        constraint = organization.authorizes(&interface_index.header()?.approve_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = interface_index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut, constraint = interface_index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub interface_index: IndexAccount,
    #[account(
        constraint = implementation_index.kind()? == DocumentKind::Implementation @ RegistryError::WrongIndexKind,
        constraint = implementation_index.header()?.interface == *interface_index.address()
            @ RegistryError::WrongAccount
    )]
    pub implementation_index: IndexAccount,
    pub system_program: Program<System>,
}

pub fn approve_implementation(ctx: &mut Context<ApproveImplementation>) -> Result<()> {
    let accounts = &ctx.accounts;
    let mut interface_view = *accounts.interface_index.account();

    index::push_approved(&mut interface_view, accounts.payer.account(), accounts.implementation_index.address())
}

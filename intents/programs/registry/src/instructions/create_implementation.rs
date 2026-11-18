use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::{IndexAccount, VersionIndexV1};
use crate::state::organization::OrganizationV1;
use crate::state::INDEX_SEED;

pub const IMPLEMENTATION_KIND_SEED: &[u8] = &[DocumentKind::Implementation as u8];

/// Anyone can propose an implementation of any interface. The interface's approve authority
/// decides whether UIs show it.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_name_hash: [u8; 32])]
pub struct CreateImplementation {
    #[account(mut)]
    pub payer: Signer,
    pub organization: Account<OrganizationV1>,
    #[account(address = organization.authority @ RegistryError::WrongAuthority)]
    pub authority: Signer,
    #[account(constraint = interface_index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub interface_index: IndexAccount,
    #[account(
        init,
        payer = payer,
        seeds = [INDEX_SEED, IMPLEMENTATION_KIND_SEED, organization.address().as_ref(), _name_hash.as_ref()],
        bump
    )]
    pub index: Account<VersionIndexV1>,
    pub system_program: Program<System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CreateImplementationArgs {
    pub name_hash: [u8; 32],
    pub update_authority: Address,
}

pub fn create_implementation(ctx: &mut Context<CreateImplementation>, args: CreateImplementationArgs) -> Result<()> {
    let organization = *ctx.accounts.organization.address();
    let interface = *ctx.accounts.interface_index.address();
    let index = &mut *ctx.accounts.index;
    index.kind = DocumentKind::Implementation.into();
    index.organization = organization;
    index.name_hash = args.name_hash;
    index.update_authority = args.update_authority;
    index.interface = interface;

    Ok(())
}

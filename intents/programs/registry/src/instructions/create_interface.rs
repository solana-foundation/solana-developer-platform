use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::VersionIndexV1;
use crate::state::organization::OrganizationV1;
use crate::state::INDEX_SEED;

pub const INTERFACE_KIND_SEED: &[u8] = &[DocumentKind::Interface as u8];

#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_name_hash: [u8; 32])]
pub struct CreateInterface {
    #[account(mut)]
    pub payer: Signer,
    pub organization: Account<OrganizationV1>,
    #[account(address = organization.authority @ RegistryError::WrongAuthority)]
    pub authority: Signer,
    #[account(
        init,
        payer = payer,
        seeds = [INDEX_SEED, INTERFACE_KIND_SEED, organization.address().as_ref(), _name_hash.as_ref()],
        bump
    )]
    pub index: Account<VersionIndexV1>,
    pub system_program: Program<System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CreateInterfaceArgs {
    pub name_hash: [u8; 32],
    pub update_authority: Address,
    pub approve_authority: Address,
}

pub fn create_interface(ctx: &mut Context<CreateInterface>, args: CreateInterfaceArgs) -> Result<()> {
    let organization = *ctx.accounts.organization.address();
    let index = &mut *ctx.accounts.index;
    index.kind = DocumentKind::Interface.into();
    index.organization = organization;
    index.name_hash = args.name_hash;
    index.update_authority = args.update_authority;
    index.approve_authority = args.approve_authority;

    Ok(())
}

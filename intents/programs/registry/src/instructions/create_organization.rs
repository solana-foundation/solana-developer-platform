use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::config::RegistryConfigV1;
use crate::state::organization::{check_name, OrganizationV1, MAX_ORGANIZATION_NAME};
use crate::state::{CONFIG_SEED, ORGANIZATION_SEED};

/// While the config gates organizations, only its admin creates one, and names the authority of
/// whoever asked for it. Otherwise the name is first come. Either way the creator names the
/// authority, which need not sign.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_name_hash: [u8; 32])]
pub struct CreateOrganization {
    #[account(mut)]
    pub payer: Signer,
    #[account(
        constraint = !config.organizations_gated.get() || *creator.address() == config.admin
            @ RegistryError::OrganizationsGated
    )]
    pub creator: Signer,
    #[account(seeds = [CONFIG_SEED], bump)]
    pub config: Account<RegistryConfigV1>,
    #[account(init, payer = payer, seeds = [ORGANIZATION_SEED, _name_hash.as_ref()], bump)]
    pub organization: Account<OrganizationV1>,
    pub system_program: Program<System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CreateOrganizationArgs<'a> {
    pub name_hash: [u8; 32],
    pub name: &'a [u8],
    pub authority: Address,
}

impl CreateOrganizationArgs<'_> {
    /// The name is valid, and `name_hash` is its SHA-256.
    pub fn check_name(&self) -> Result<()> {
        check_name(self.name, MAX_ORGANIZATION_NAME)?;
        require!(anchor_lang::sha256(self.name) == self.name_hash, RegistryError::WrongNameHash);

        Ok(())
    }
}

pub fn create_organization(ctx: &mut Context<CreateOrganization>, args: CreateOrganizationArgs<'_>) -> Result<()> {
    let organization = &mut *ctx.accounts.organization;
    organization.authority = args.authority;
    organization.name_hash = args.name_hash;
    organization.name_len = u8::try_from(args.name.len()).map_err(|_| RegistryError::BadName)?;
    organization.name.get_mut(..args.name.len()).ok_or(RegistryError::BadName)?.copy_from_slice(args.name);

    Ok(())
}

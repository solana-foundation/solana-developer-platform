use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::organization::OrganizationV1;

#[derive(Accounts)]
pub struct SetOrganizationAuthority {
    #[account(mut)]
    pub organization: Account<OrganizationV1>,
    #[account(address = organization.authority @ RegistryError::WrongAuthority)]
    pub authority: Signer,
}

pub fn set_organization_authority(ctx: &mut Context<SetOrganizationAuthority>, new_authority: Address) -> Result<()> {
    ctx.accounts.organization.authority = new_authority;

    Ok(())
}

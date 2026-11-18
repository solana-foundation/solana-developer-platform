use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;

/// A change to an index by its update authority. `organization` is the index's own, which resolves
/// an authority of `Address::default()`.
#[derive(Accounts)]
pub struct UpdateAuthorityChange {
    #[account(
        constraint = organization.authorizes(&index.header()?.update_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut)]
    pub index: IndexAccount,
}

pub fn set_update_authority(ctx: &mut Context<UpdateAuthorityChange>, new_authority: Address) -> Result<()> {
    let mut view = *ctx.accounts.index.account();
    index::header_mut(&mut view)?.update_authority = new_authority;

    Ok(())
}

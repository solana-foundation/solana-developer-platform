use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;

/// A change to an interface index by its approve authority. `organization` is the index's own,
/// which resolves an authority of `Address::default()`.
#[derive(Accounts)]
pub struct ApproveAuthorityChange {
    #[account(
        constraint = organization.authorizes(&index.header()?.approve_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut, constraint = index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub index: IndexAccount,
}

pub fn set_approve_authority(ctx: &mut Context<ApproveAuthorityChange>, new_authority: Address) -> Result<()> {
    let mut view = *ctx.accounts.index.account();
    index::header_mut(&mut view)?.approve_authority = new_authority;

    Ok(())
}

use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use super::VersionArgs;
use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;

/// A change to the approval of one version of an implementation, by its interface's approve
/// authority. `organization` is the interface's.
#[derive(Accounts)]
pub struct SetVersionApproval {
    #[account(
        constraint = organization.authorizes(&interface_index.header()?.approve_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = interface_index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(constraint = interface_index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub interface_index: IndexAccount,
    #[account(
        mut,
        constraint = implementation_index.kind()? == DocumentKind::Implementation @ RegistryError::WrongIndexKind,
        constraint = implementation_index.header()?.interface == *interface_index.address()
            @ RegistryError::WrongAccount
    )]
    pub implementation_index: IndexAccount,
}

pub fn approve_version(ctx: &mut Context<SetVersionApproval>, args: VersionArgs) -> Result<()> {
    set_version_approval(ctx, &args, true)
}

pub(super) fn set_version_approval(
    ctx: &Context<SetVersionApproval>,
    args: &VersionArgs,
    approved: bool,
) -> Result<()> {
    let mut implementation_view = *ctx.accounts.implementation_index.account();

    index::set_version_approved(&mut implementation_view, &args.semver(), approved)
}

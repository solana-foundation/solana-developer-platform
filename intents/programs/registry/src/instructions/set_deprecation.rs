use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::index::{self, IndexAccount};
use crate::state::organization::OrganizationV1;
use crate::state::wire::{PodBool, PodU64};

/// Marks a document deprecated, or clears the mark. The replacement, when there is one, is an index
/// of the same kind, and for an implementation, of the same interface.
#[derive(Accounts)]
pub struct SetDeprecation {
    #[account(
        constraint = organization.authorizes(&index.header()?.update_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut)]
    pub index: IndexAccount,
    #[account(
        constraint = replacement.address() != index.address() @ RegistryError::WrongReplacement,
        constraint = replacement.kind()? == index.kind()?
            && replacement.header()?.interface == index.header()?.interface
            @ RegistryError::WrongReplacement
    )]
    pub replacement: Option<IndexAccount>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct SetDeprecationArgs {
    pub deprecated: bool,
    pub end_of_life: u64,
}

pub fn set_deprecation(ctx: &mut Context<SetDeprecation>, args: SetDeprecationArgs) -> Result<()> {
    let replaced_by = match (&ctx.accounts.replacement, args.deprecated) {
        (Some(replacement), true) => *replacement.address(),
        _ => Address::default(),
    };

    let mut view = *ctx.accounts.index.account();
    let mut header = index::header_mut(&mut view)?;
    header.deprecated = PodBool::from(args.deprecated);
    header.replaced_by = replaced_by;
    header.end_of_life = PodU64::from(if args.deprecated { args.end_of_life } else { 0 });

    Ok(())
}

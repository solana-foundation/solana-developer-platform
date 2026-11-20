use anchor_lang::prelude::*;
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::index::IndexAccount;
use crate::state::version::{ImplementationVersion, InterfaceVersion};
use crate::verify::{self, SegmentLayout};

/// The accounts of `check_intent` and its variants. `verify::check` gives the remaining accounts.
#[derive(Accounts)]
pub struct CheckIntent {
    pub fee_payer: Signer,
    pub rent_payer: UncheckedAccount,
    #[account(constraint = interface_index.kind()? == DocumentKind::Interface @ RegistryError::WrongIndexKind)]
    pub interface_index: IndexAccount,
    #[account(
        constraint = implementation_index.kind()? == DocumentKind::Implementation @ RegistryError::WrongIndexKind,
        constraint = implementation_index.header()?.interface == *interface_index.address()
            @ RegistryError::WrongAccount
    )]
    pub implementation_index: IndexAccount,
    pub interface_version: InterfaceVersion,
    pub implementation_version: ImplementationVersion,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CheckArgs<'a> {
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub bumps: &'a [u8],
    pub builder_bumps: &'a [u8],
    pub layout: SegmentLayout,
    pub chain_len: u8,
    pub instructions: &'a [u8],
    /// The witness of each intent output (`verify::nested`), whose accounts end the accounts.
    pub nested: &'a [u8],
    /// The signer's book, then the index of each entry that the message prints as a `u16`. Only
    /// `check_intent_message` and `check_intent_digest` read it. An option costs one byte when a
    /// message prints no label, and a bunker's proposal has few bytes to spare.
    pub labels: Option<&'a [u8]>,
}

pub fn check_intent(ctx: &mut Context<CheckIntent>, args: CheckArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_intent(&ctx.accounts, &passed, args)
}

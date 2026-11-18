use anchor_lang::prelude::*;

use super::check_intent::{CheckArgs, CheckIntent};
use crate::verify;

/// The arguments of `check_intent_message` and `check_intent_digest`.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct MessageArgs<'a> {
    pub check: CheckArgs<'a>,
    /// The owner of the bunker that acts for the signer. The message then calls the bunker's vault
    /// `your bunker vault`, and the registry derives the vault itself.
    pub bunker_owner: Option<Address>,
}

pub fn check_intent_message(ctx: &mut Context<CheckIntent>, args: MessageArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_intent_message(&ctx.accounts, &passed, args)
}

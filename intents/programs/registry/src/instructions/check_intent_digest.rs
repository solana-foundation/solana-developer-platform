use anchor_lang::prelude::*;

use super::check_intent::CheckIntent;
use super::check_intent_message::MessageArgs;
use crate::verify;

pub fn check_intent_digest(ctx: &mut Context<CheckIntent>, args: MessageArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_intent_digest(&ctx.accounts, &passed, args)
}

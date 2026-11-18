use anchor_lang::prelude::*;

use super::check_intent::{CheckArgs, CheckIntent};
use crate::verify;

pub fn check_intent_message(ctx: &mut Context<CheckIntent>, args: CheckArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_intent_message(&ctx.accounts, &passed, args)
}

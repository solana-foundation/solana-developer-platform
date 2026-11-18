use anchor_lang::prelude::*;

use super::check_intent::{CheckArgs, CheckIntent};
use crate::verify;

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CheckAfterArgs<'a> {
    pub check: CheckArgs<'a>,
    /// Each guarded account's state before the calling program ran the instructions.
    pub before: &'a [u8],
}

pub fn check_intent_after(ctx: &mut Context<CheckIntent>, args: CheckAfterArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_intent_after(&ctx.accounts, &passed, args.check, args.before)
}

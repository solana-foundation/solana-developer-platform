use anchor_lang::prelude::*;

use super::remember_guards::{HeldGuardAccounts, HeldGuardArgs};
use crate::verify;

pub fn check_guards(ctx: &mut Context<HeldGuardAccounts>, args: HeldGuardArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::check_guards(&ctx.accounts, &passed, args)
}

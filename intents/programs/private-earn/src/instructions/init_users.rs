//! `init_users`: creates the empty user tree.

use anchor_lang::prelude::*;

use crate::state::{Users, USERS_SEED};

#[derive(Accounts)]
pub struct InitUsers {
    #[account(mut)]
    pub payer: Signer,
    #[account(init, payer = payer, seeds = [USERS_SEED], bump)]
    pub users: Users,
    pub system_program: Program<System>,
}

impl InitUsers {
    pub fn handler(ctx: &mut Context<Self>) -> Result<()> {
        ctx.accounts.users.init_tree()
    }
}

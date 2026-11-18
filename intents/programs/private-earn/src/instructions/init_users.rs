//! `init_users`: creates the empty user tree, and pays the rent of the account with every root
//! kept. A CPI creates at most 10 KiB, so the account starts with one root and `register` grows it.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

use crate::state::{UserTree, Users, UsersV1, USERS_SEED};

#[derive(Accounts)]
pub struct InitUsers {
    #[account(mut)]
    pub payer: Signer,
    #[account(init, payer = payer, space = Users::space_for(1), seeds = [USERS_SEED], bump)]
    pub users: Users,
    pub system_program: Program<System>,
}

impl InitUsers {
    pub fn handler(ctx: &mut Context<Self>) -> Result<()> {
        let accounts = &mut ctx.accounts;
        let full_rent = Rent::get()?.try_minimum_balance(UsersV1::FULL_SPACE)?;
        let deficit = full_rent.saturating_sub(accounts.users.view().lamports());

        let transfer = Transfer { from: accounts.payer.cpi_handle_mut(), to: accounts.users.try_to_cpi_handle_mut()? };
        system_program::transfer(CpiContext::new(accounts.system_program.address(), transfer), deficit)?;

        accounts.users.init_tree()
    }
}

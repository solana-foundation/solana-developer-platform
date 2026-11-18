use anchor_lang::prelude::*;

use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED};

/// Anyone can open a bunker for an owner, because only the owner's signed text moves its funds.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_owner: Address)]
pub struct Open {
    #[account(mut)]
    pub payer: Signer,
    #[account(init, payer = payer, seeds = [BUNKER_SEED, _owner.as_ref()], bump)]
    pub bunker: Account<BunkerV1>,
    pub system_program: Program<System>,
}

impl Open {
    pub fn handler(ctx: &mut Context<Self>, owner: Address) -> Result<()> {
        let (_, vault_bump) = anchor_lang::find_program_address(&[VAULT_SEED, owner.as_ref()], &crate::ID);

        let bunker = &mut *ctx.accounts.bunker;
        bunker.owner = owner;
        bunker.nonce = [0; 8];
        bunker.bump = ctx.bumps.bunker;
        bunker.vault_bump = vault_bump;

        Ok(())
    }
}

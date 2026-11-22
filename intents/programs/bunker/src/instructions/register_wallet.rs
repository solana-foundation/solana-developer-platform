use anchor_lang::prelude::*;

use crate::state::{BunkerV1, WalletLookupV1, BUNKER_SEED, VAULT_SEED, WALLET_LOOKUP_SEED, WALLET_LOOKUP_VERSION};

#[derive(Accounts)]
pub struct RegisterWallet {
    #[account(mut)]
    pub payer: Signer,
    #[account(seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    #[account(init, payer = payer, seeds = [WALLET_LOOKUP_SEED, vault.address().as_ref()], bump)]
    pub lookup: Account<WalletLookupV1>,
    pub system_program: Program<System>,
}

impl RegisterWallet {
    pub fn handler(ctx: &mut Context<Self>) -> Result<()> {
        let lookup = &mut *ctx.accounts.lookup;
        lookup.version = WALLET_LOOKUP_VERSION;
        lookup.owner = ctx.accounts.bunker.owner;
        lookup.bump = ctx.bumps.lookup;
        lookup.max_message_age_seconds = [0; 4];
        lookup.reserved = [0; 2];

        Ok(())
    }
}

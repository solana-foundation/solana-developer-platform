use anchor_lang::prelude::*;
use sdp_intents_inner_intent::REGISTRY;

use crate::execution::Execution;
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED, WALLET_LOOKUP_SEED};
use crate::BunkerError;

#[derive(Accounts)]
pub struct ExecuteCompact {
    // allow-unsigned-write: the registry checks the owner's signature before the nonce changes.
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(mut, seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    #[account(address = REGISTRY @ BunkerError::WrongAccount)]
    pub registry: UncheckedAccount,
    #[account(seeds = [WALLET_LOOKUP_SEED, vault.address().as_ref()], bump)]
    pub wallet_lookup: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CompactExecuteArgs<'a> {
    pub invocation: &'a [u8],
    pub issued_at: u64,
    pub signature: [u8; 64],
}

impl ExecuteCompact {
    pub fn handler(ctx: &mut Context<Self>, args: &CompactExecuteArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &mut ctx.accounts;
        let mut execution = Execution {
            bunker: &mut accounts.bunker,
            wallet_lookup: &accounts.wallet_lookup,
            vault_bump: ctx.bumps.vault,
        };

        execution.run_compact(args, &remaining, None)
    }
}

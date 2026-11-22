use anchor_lang::prelude::*;
use sdp_intents_inner_intent::REGISTRY;

use super::execute_compact::CompactExecuteArgs;
use crate::execution::Execution;
use crate::fee::{RelayFeeArgs, RelayPayment};
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED, WALLET_LOOKUP_SEED};
use crate::BunkerError;

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct CompactPaidArgs<'a> {
    pub amount: u64,
    pub execute: CompactExecuteArgs<'a>,
}

#[derive(Accounts)]
pub struct ExecuteCompactWithFee {
    // allow-unsigned-write: the registry checks the owner's signature before the nonce changes.
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(mut, seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    #[account(address = REGISTRY @ BunkerError::WrongAccount)]
    pub registry: UncheckedAccount,
    #[account(seeds = [WALLET_LOOKUP_SEED, vault.address().as_ref()], bump)]
    pub wallet_lookup: UncheckedAccount,
    #[account(mut, constraint = relay_recipient.address() != vault.address() @ BunkerError::WrongAccount)]
    pub relay_recipient: UncheckedAccount,
    pub fee_mint: UncheckedAccount,
}

impl ExecuteCompactWithFee {
    pub fn handler(ctx: &mut Context<Self>, args: &CompactPaidArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &mut ctx.accounts;
        let fee = RelayFeeArgs {
            amount: args.amount,
            mint: *accounts.fee_mint.address(),
            recipient: *accounts.relay_recipient.address(),
        };
        let payment =
            RelayPayment::parse(&fee, accounts.fee_mint.account(), accounts.relay_recipient.account(), &remaining)?;
        let owner = accounts.bunker.owner;
        let bump = [ctx.bumps.vault];
        let mut execution = Execution {
            bunker: &mut accounts.bunker,
            wallet_lookup: &accounts.wallet_lookup,
            vault_bump: ctx.bumps.vault,
        };
        execution.run_compact(&args.execute, payment.intent_accounts(), Some(&payment.terms()))?;

        payment.pay(accounts.vault.account(), &[VAULT_SEED, owner.as_ref(), &bump])
    }
}

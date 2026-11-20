use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{REGISTRY, SLOT_HASHES};

use crate::execution::Execution;
use crate::fee::{RelayFeeArgs, RelayPayment};
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED};
use crate::{BunkerError, ExecuteArgs};

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ExecuteWithFeeArgs<'a> {
    pub fee: RelayFeeArgs,
    pub execute: ExecuteArgs<'a>,
}

#[derive(Accounts)]
#[instruction(_args: ExecuteWithFeeArgs<'_>)]
pub struct ExecuteWithFee {
    // allow-unsigned-write: the owner signs the text and the nonce that the handler checks.
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(mut, seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    #[account(address = REGISTRY @ BunkerError::WrongAccount)]
    pub registry: UncheckedAccount,
    #[account(address = SLOT_HASHES @ BunkerError::WrongAccount)]
    pub slot_hashes: UncheckedAccount,
    #[account(mut, address = _args.fee.recipient @ BunkerError::WrongAccount,
        constraint = relay_recipient.address() != vault.address() @ BunkerError::WrongAccount)]
    pub relay_recipient: UncheckedAccount,
    #[account(address = _args.fee.mint @ BunkerError::WrongAccount)]
    pub fee_mint: UncheckedAccount,
}

impl ExecuteWithFee {
    pub fn handler(ctx: &mut Context<Self>, args: &ExecuteWithFeeArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &mut ctx.accounts;
        let owner = accounts.bunker.owner;
        let bump = [ctx.bumps.vault];
        let payment = RelayPayment::parse(
            &args.fee,
            accounts.fee_mint.account(),
            accounts.relay_recipient.account(),
            &remaining,
        )?;
        let mut execution =
            Execution { bunker: &mut accounts.bunker, slot_hashes: &accounts.slot_hashes, vault_bump: ctx.bumps.vault };
        execution.run(&args.execute, payment.intent_accounts(), Some(&payment.terms()))?;

        payment.pay(accounts.vault.account(), &[VAULT_SEED, owner.as_ref(), &bump])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::InstructionData;

    #[test]
    fn the_fee_precedes_the_execute_arguments() {
        let fee = RelayFeeArgs {
            amount: 5000,
            mint: Address::new_from_array([0; 32]),
            recipient: Address::new_from_array([9; 32]),
        };
        let check = [7, 8, 9];
        let signature = [5; 64];
        let text = b"signed text";
        let args = ExecuteWithFeeArgs { fee, execute: ExecuteArgs { check: &check, recent: 42, signature, text } };
        let actual = crate::instruction::ExecuteWithFee { args }.data();
        let discriminator = &anchor_lang::sha256(b"global:execute_with_fee")[..8];
        let expected = [
            discriminator,
            &5000u64.to_le_bytes(),
            &[0; 32],
            &[9; 32],
            &3u32.to_le_bytes(),
            &check,
            &42u64.to_le_bytes(),
            &signature,
            &11u32.to_le_bytes(),
            text,
        ]
        .concat();

        assert_eq!(actual, expected);
    }
}

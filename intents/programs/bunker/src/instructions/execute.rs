//! `execute`: one intent that the owner signed as text. The remaining accounts are the registry's
//! `check_intent_digest` accounts.

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{REGISTRY, SLOT_HASHES};

use crate::error::BunkerError;
use crate::execution::Execution;
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED};

#[derive(Accounts)]
pub struct Execute {
    // allow-unsigned-write: the handler checks the owner's signature of the text, which names the
    // nonce that it counts up.
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    #[account(address = REGISTRY @ BunkerError::WrongAccount)]
    pub registry: UncheckedAccount,
    #[account(address = SLOT_HASHES @ BunkerError::WrongAccount)]
    pub slot_hashes: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ExecuteArgs<'a> {
    /// The data of the registry's `check_intent_digest` for the intent.
    pub check: &'a [u8],
    /// The slot that the text names, which the SlotHashes sysvar must still hold.
    pub recent: u64,
    pub signature: [u8; 64],
    /// The text that the owner signed: the intent's part, then the bunker's suffix.
    pub text: &'a [u8],
}

impl Execute {
    pub fn handler(ctx: &mut Context<Self>, args: &ExecuteArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &mut ctx.accounts;
        let mut execution =
            Execution { bunker: &mut accounts.bunker, slot_hashes: &accounts.slot_hashes, vault_bump: ctx.bumps.vault };

        execution.run(args, &remaining, None)
    }
}

#[cfg(test)]
mod tests {
    use anchor_lang::InstructionData;

    use super::ExecuteArgs;

    /// `sdp_intents_check_call::bunker` builds these bytes by hand.
    #[test]
    fn the_data_is_the_arguments_in_order() {
        let check = [7, 8, 9];
        let signature = [5; 64];
        let text = b"text";
        let args = ExecuteArgs { check: &check, recent: 42, signature, text };
        let data = crate::instruction::Execute { args }.data();
        let discriminator = &anchor_lang::sha256(b"global:execute")[..8];
        let expected =
            [discriminator, &3u32.to_le_bytes(), &check, &42u64.to_le_bytes(), &signature, &4u32.to_le_bytes(), text]
                .concat();

        assert_eq!(data, expected);
    }
}

//! `execute`: one intent that the owner signed as text. The remaining accounts are the registry's
//! `check_intent_digest` accounts.

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{CheckData, InnerIntent, REGISTRY, SLOT_HASHES};
use sdp_intents_render::bunker_suffix;

use crate::error::BunkerError;
use crate::recent::recent_slot;
use crate::signed::signed_text;
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED};
use crate::CLUSTER;

#[derive(Accounts)]
pub struct Execute {
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    pub instructions: Sysvar<SysvarInstructions>,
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
}

impl Execute {
    pub fn handler(ctx: &mut Context<Self>, args: &ExecuteArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &mut ctx.accounts;
        let owner = accounts.bunker.owner;

        let signed = signed_text(&accounts.instructions)?;
        require!(signed.signer == owner, BunkerError::WrongSigner);

        let inner = InnerIntent { accounts: &remaining, check: args.check, caller: &crate::ID };
        let vault = accounts.vault.address();
        let payers = inner.payers().map_err(ProgramError::from)?;
        require!(payers.iter().all(|payer| *payer != vault), BunkerError::VaultPays);

        let data = CheckData::read(args.check).map_err(ProgramError::from)?;
        let nonce = accounts.bunker.nonce();
        let recent = recent_slot(accounts.slot_hashes.account(), args.recent)?;
        let suffix = bunker_suffix(CLUSTER, nonce, data.expires_at, &recent);
        let intent_text = signed.text.strip_suffix(suffix.as_bytes()).ok_or(BunkerError::WrongText)?;
        require!(anchor_lang::sha256(intent_text) == inner.checked_digest(Some(&owner))?, BunkerError::WrongText);

        accounts.bunker.nonce = nonce.checked_add(1).ok_or(BunkerError::BadData)?.to_le_bytes();

        let vault_seeds: [&[u8]; 3] = [VAULT_SEED, owner.as_ref(), &[ctx.bumps.vault]];
        inner.run(&data, &vault_seeds)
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
        let data = crate::instruction::Execute { args: ExecuteArgs { check: &check, recent: 42 } }.data();
        let discriminator = &anchor_lang::sha256(b"global:execute")[..8];

        assert_eq!(data, [discriminator, &3u32.to_le_bytes(), &check, &42u64.to_le_bytes()].concat());
    }
}

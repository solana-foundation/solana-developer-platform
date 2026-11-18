//! `execute`: one intent that the owner signed as text. The remaining accounts are the registry's
//! `check_intent_message` accounts.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_render::{bunker_suffix, RecentSlot};

use crate::error::BunkerError;
use crate::recent::recent_slot;
use crate::signed::signed_text;
use crate::state::{BunkerV1, BUNKER_SEED, VAULT_SEED};
use crate::CLUSTER;
use sdp_intents_inner_intent::{CheckData, InnerIntent, REGISTRY};

#[derive(Accounts)]
pub struct Execute {
    #[account(mut)]
    pub bunker: Account<BunkerV1>,
    pub vault: UncheckedAccount,
    pub instructions: Sysvar<SysvarInstructions>,
    pub registry: UncheckedAccount,
    pub slot_hashes: UncheckedAccount,
}

/// The text that the owner signs: the intent's part, which the registry renders, then
/// ` || bunker on <cluster> | nonce <nonce> | expires <UTC time> | after slot <slot> <hash>`.
pub fn signed_text_for(intent_text: &[u8], nonce: u64, expires_at: u64, recent: &RecentSlot) -> Vec<u8> {
    [intent_text, bunker_suffix(CLUSTER, nonce, expires_at, recent).as_bytes()].concat()
}

impl Execute {
    pub fn execute(&mut self, check: &[u8], recent: u64, remaining: &[AccountView]) -> Result<()> {
        require!(*self.registry.address() == REGISTRY, BunkerError::WrongAccount);

        let owner = self.bunker.owner;
        let bunker_seeds: [&[u8]; 3] = [BUNKER_SEED, owner.as_ref(), &[self.bunker.bump]];
        require!(
            create_program_address(&bunker_seeds, &crate::ID)? == *self.bunker.address(),
            BunkerError::WrongAccount
        );

        let vault_bump = [self.bunker.vault_bump];
        let vault_seeds: [&[u8]; 3] = [VAULT_SEED, owner.as_ref(), &vault_bump];
        require!(create_program_address(&vault_seeds, &crate::ID)? == *self.vault.address(), BunkerError::WrongAccount);

        let signed = signed_text(&self.instructions)?;
        require!(signed.signer == owner, BunkerError::WrongSigner);

        let inner = InnerIntent { accounts: remaining, check, caller: &crate::ID };
        let vault = self.vault.address();
        let payers = inner.payers().map_err(ProgramError::from)?;
        require!(payers.iter().all(|payer| *payer != vault), BunkerError::VaultPays);

        let data = CheckData::read(check).map_err(ProgramError::from)?;
        let nonce = self.bunker.nonce();
        let recent = recent_slot(self.slot_hashes.account(), recent)?;
        let expected = signed_text_for(&inner.checked_text()?, nonce, data.expires_at, &recent);
        require!(signed.text == expected, BunkerError::WrongText);

        self.bunker.nonce = nonce.checked_add(1).ok_or(BunkerError::BadData)?.to_le_bytes();
        inner.run(&data, &vault_seeds)
    }
}

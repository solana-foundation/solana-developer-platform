use anchor_lang::prelude::*;
use sdp_intents_bunker_text::{bunker_settings_text, MessageAge};

use crate::state::{BunkerV1, WalletLookupV1, BUNKER_SEED, VAULT_SEED, WALLET_LOOKUP_SEED};
use crate::{policy, BunkerError, CLUSTER};

#[derive(Accounts)]
pub struct Configure {
    // allow-unsigned-write: the owner signs the new policy and the current nonce.
    #[account(mut, seeds = [BUNKER_SEED, bunker.owner.as_ref()], bump = bunker.bump)]
    pub bunker: Account<BunkerV1>,
    #[account(seeds = [VAULT_SEED, bunker.owner.as_ref()], bump = bunker.vault_bump)]
    pub vault: UncheckedAccount,
    // allow-unsigned-write: the handler verifies the controlling owner's text signature.
    #[account(mut, seeds = [WALLET_LOOKUP_SEED, vault.address().as_ref()], bump = lookup.bump,
        constraint = lookup.owner == bunker.owner @ BunkerError::WrongAccount,
        constraint = lookup.version == 1 && lookup.reserved == [0; 2] @ BunkerError::BadData)]
    pub lookup: Account<WalletLookupV1>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ConfigureArgs {
    pub max_message_age_seconds: u32,
    pub issued_at: u64,
    pub expires_at: u64,
    pub signature: [u8; 64],
}

impl Configure {
    pub fn handler(ctx: &mut Context<Self>, args: &ConfigureArgs) -> Result<()> {
        let accounts = &mut ctx.accounts;
        let maximum = MessageAge::try_from(args.max_message_age_seconds).map_err(|_| BunkerError::InvalidWindow)?;
        let current = MessageAge::stored(u32::from_le_bytes(accounts.lookup.max_message_age_seconds));
        let window = policy::window(args.issued_at, args.expires_at, current)?;
        let vault = sdp_intents_spec::Address(accounts.vault.address().to_bytes());
        let text = bunker_settings_text(&vault, CLUSTER, accounts.bunker.nonce(), maximum, window);
        brine_ed25519::verify_strict(&accounts.bunker.owner, &args.signature, &[text.as_bytes()])
            .map_err(|_| BunkerError::WrongSignature)?;
        accounts.bunker.nonce = accounts.bunker.nonce().checked_add(1).ok_or(BunkerError::BadData)?.to_le_bytes();
        accounts.lookup.max_message_age_seconds = maximum.seconds().to_le_bytes();

        Ok(())
    }
}
